<?php
/* Mover Dashboard: records each mover run for the history.
 *
 *   php recorder.php --trigger schedule|manual|page [--wait SECONDS]
 *       Wait (up to --wait) for the mover, then sample it every 5 s until it finishes and
 *       save the run: its speed, the file being copied and where to, and at the end every
 *       file from the mover's log with its result, drive and size.
 *   php recorder.php --check
 *       Every 30 minutes: record a run that is going on unwatched, add runs that finished
 *       unseen (from the mover's log: files and timing, no speed), and keep this plugin's
 *       cron line in step with the mover's schedule.
 *
 * Cron (written by --check): the mover's own schedule starts the recorder the same minute,
 * and the 30-minute check catches runs started any other way. The Move button on Main and
 * an open dashboard also start it. Only ever reads what the mover does.
 */

require_once __DIR__.'/history.php';

const MM_SAMPLE = 5;                        // seconds between samples
const MM_MAX_LOOKUPS = 5000;                // files whose drive and size are looked up
const MM_CRON = '/boot/config/plugins/mover.dashboard/mover.dashboard.cron';

$opt = getopt('', ['trigger:', 'wait:', 'check', 'sizes', 'measure']);
@mkdir(MM_STATE, 0700, true);

// --- cron (mm_cron_match and mm_mover_schedule are in history.php) --------------------------

// The recorder follows the mover's schedule; written to the flash drive only when it changes.
function mm_sync_cron() {
  $php = '/usr/bin/php '.MM_PLUGIN.'/include/recorder.php';
  $cron = "# Mover Dashboard: record each mover run (same schedule as the mover), and check every 30 minutes\n";
  $schedule = mm_mover_schedule();
  if (preg_match('/^\S+(\s+\S+){4}$/', $schedule)) $cron .= "$schedule $php --trigger schedule --wait 180 &> /dev/null\n";
  $cron .= "*/30 * * * * $php --check &> /dev/null\n";
  if (@file_get_contents(MM_CRON) === $cron) return;
  if (@file_put_contents(MM_CRON, $cron) !== false) exec('/usr/local/sbin/update_cron');
}

// --- one sample, from the dashboard's own status script -------------------------------------

function mm_sample() {
  $json = shell_exec('/usr/bin/php '.escapeshellarg(MM_PLUGIN.'/include/status.php').' 2>/dev/null');
  $d = json_decode((string)$json, true);
  if (!is_array($d)) return null;
  $data = $parity = 0;
  foreach ($d['devices'] ?? [] as $dev) {
    if ($dev['type'] === 'Data') $data += $dev['write'];
    if ($dev['type'] === 'Parity') $parity = max($parity, $dev['write']);
  }
  return ['d' => $d, 'w' => round($data / 1048576, 1), 'p' => round($parity / 1048576, 1)];
}

// --- recording a run ------------------------------------------------------------------------

function mm_record($trigger, $wait) {
  $lock = fopen(MM_STATE.'/recorder.lock', 'c');
  if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) return;          // already recording
  file_put_contents(MM_STATE.'/recorder.pid', getmypid());

  $until = time() + $wait;
  while (!mm_mover_running() && time() < $until) sleep(2);
  if (!mm_mover_running()) { @unlink(MM_STATE.'/recorder.pid'); return; }

  $start = (int)@filemtime('/var/run/mover.pid') ?: time();
  $from = time();
  // What started it: the mover's schedule if it began on a scheduled minute, the Move button
  // if that is what called us or the button was clicked just before the run began (the note
  // history.php leaves), otherwise something else (the command line, another plugin).
  $click = (int)@file_get_contents(MM_STATE.'/move-click');
  if ($click && $click >= $start - 60 && $click <= $start + 10) $trigger = 'manual';
  $trigger = mm_cron_match(mm_mover_schedule(), $start) ? 'schedule' : ($trigger === 'manual' ? 'manual' : 'other');
  $run = [
    'v' => 1, 'id' => date('Ymd-His', $start), 'start' => $start, 'end' => null, 'trigger' => $trigger,
    'recorded' => $from - $start <= 30 ? 'full' : 'partial', 'recordedFrom' => $from,
    'turbo' => null, 'samples' => [], 'marks' => [], 'files' => [],
  ];

  // While the mover runs: speed every 5 s, and each file seen being copied, with its drive.
  $seen = [];
  while (mm_mover_running()) {
    $s = mm_sample();
    if ($s) {
      $d = $s['d'];
      $t = time() - $start;
      $run['samples'][] = [$t, $s['w'], $s['p']];
      $run['turbo'] ??= $d['turbo'] ?? null;
      $cur = $d['current'] ?? null;
      if ($cur && $cur['rel'] && !isset($seen[$cur['rel']])) {
        $seen[$cur['rel']] = ['disk' => $cur['disk'], 'size' => $cur['size']];
        $run['marks'][] = [$t, $cur['rel'], $cur['disk'], $cur['size']];
      }
      mm_write_json(MM_STATE.'/run-live.json', [
        'id' => $run['id'], 'start' => $start, 'trigger' => $trigger, 'recorded' => $run['recorded'],
        'samples' => $run['samples'], 'marks' => $run['marks'], 'progress' => $d['progress'] ?? null,
      ]);
    }
    sleep(MM_SAMPLE);
  }
  $run['end'] = time();
  sleep(2);                                                        // let the last log lines land

  // Every file from the mover's log, with the drive it went to and its size.
  $run['files'] = mm_log_files($start - 5, $run['end'] + 5);
  mm_lookup($run['files'], $seen, MM_MAX_LOOKUPS);
  mm_totals($run);
  mm_save_run(mm_history_dir(), $run);
  @unlink(MM_STATE.'/run-live.json');
  @unlink(MM_STATE.'/recorder.pid');
}

// --- runs that finished unseen: from the mover's log ----------------------------------------

function mm_import_missed() {
  $dir = mm_history_dir();
  if (!$dir) return;
  $lines = mm_log_lines();
  $known = array_column(mm_index($dir), 'start');
  $keep = time() - mm_settings()['days'] * 86400;
  $schedule = mm_mover_schedule();
  $click = (int)@file_get_contents(MM_STATE.'/move-click');           // the last Move button click
  foreach (mm_log_runs($lines) as [$start, $end]) {
    if (!$start || !$end || $start < $keep) continue;
    foreach ($known as $k) if (abs($k - $start) <= 90) continue 2;   // recorded already
    $run = [
      'v' => 1, 'id' => date('Ymd-His', $start), 'start' => $start, 'end' => $end,
      'trigger' => mm_cron_match($schedule, $start) ? 'schedule'
        : ($click && $click >= $start - 60 && $click <= $start + 10 ? 'manual' : 'other'),
      'recorded' => 'log', 'recordedFrom' => null, 'turbo' => null,
      'samples' => [], 'marks' => [], 'files' => mm_log_files($start - 5, $end + 5, $lines),
    ];
    mm_lookup($run['files'], [], MM_MAX_LOOKUPS);
    mm_totals($run);
    mm_save_run($dir, $run);
    $known[] = $start;
  }
}

// --sizes: look up the drives and sizes of the runs imported from the mover's log again.
function mm_fill_sizes() {
  $dir = mm_history_dir();
  foreach (mm_index($dir) as $summary) {
    if (($summary['recorded'] ?? '') !== 'log') continue;
    $run = mm_read_json("$dir/{$summary['id']}.json.gz");
    if (!$run) continue;
    mm_lookup($run['files'], [], MM_MAX_LOOKUPS);
    mm_totals($run);
    mm_save_run($dir, $run);
  }
}

// For "Waiting on cache" (not while the mover runs): the size of each share that stays on a
// pool the mover empties, and how long the mover's per-file in-use check takes here (it runs
// "fuser" on each file, which looks through every program's open files, so it depends on how
// much is running). Both at the lowest priority; a few seconds in all. Opening the dashboard
// asks for it (--measure) when the last one is over 5 minutes old; the 30-minute check keeps
// it within 4 hours otherwise.
function mm_measure_pools($maxAge = 4 * 3600) {
  $old = mm_read_json(MM_STATE.'/pools.json', []);
  if (($old['t'] ?? 0) > time() - $maxAge || mm_mover_running()) return;
  $lock = fopen(MM_STATE.'/measure.lock', 'c');
  if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) return;           // one at a time
  $stays = [];
  $shares = mm_shares();
  foreach ($shares as [$use, $pool]) if ($use === 'yes' && $pool) $stays[$pool] ??= [];
  foreach ($shares as $name => [$use, $pool]) {
    if (!isset($stays[$pool]) || !in_array($use, ['only', 'prefer'], true) || !is_dir("/mnt/$pool/$name")) continue;
    // Space really used on the pool (not apparent size: docker.img and VM disks are sparse).
    $out = trim((string)shell_exec('nice -n 19 ionice -c3 du -sxk '.escapeshellarg("/mnt/$pool/$name").' 2>/dev/null'));
    if (preg_match('/^(\d+)/', $out, $m)) $stays[$pool][$name] = (int)$m[1] * 1024;
  }
  $t0 = microtime(true);
  exec('nice -n 19 fuser -s '.escapeshellarg(__FILE__).' 2>/dev/null');
  $check = round(microtime(true) - $t0, 2);
  mm_write_json(MM_STATE.'/pools.json', ['t' => time(), 'stays' => $stays, 'check' => $check]);
}

// --- main -----------------------------------------------------------------------------------

if (realpath($_SERVER['argv'][0] ?? '') !== __FILE__) return;     // included, e.g. by a test
if (isset($opt['sizes'])) {
  mm_fill_sizes();
} elseif (isset($opt['measure'])) {
  mm_measure_pools(300);
} elseif (isset($opt['check'])) {
  mm_sync_cron();
  mm_measure_pools();
  if (mm_mover_running() && !mm_recording()) mm_record('check', 0);
  mm_import_missed();
} else {
  mm_record($opt['trigger'] ?? 'manual', max(0, (int)($opt['wait'] ?? 0)));
}
