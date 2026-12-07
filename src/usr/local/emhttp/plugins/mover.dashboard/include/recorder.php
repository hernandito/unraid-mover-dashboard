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

$opt = getopt('', ['trigger:', 'wait:', 'check', 'sizes']);
@mkdir(MM_STATE, 0700, true);

// --- cron ---------------------------------------------------------------------------------

// Does a 5-field cron expression fire at $ts (to the minute)?
function mm_cron_match($expr, $ts) {
  $f = preg_split('/\s+/', trim($expr));
  if (count($f) < 5) return false;
  $now = [(int)date('i', $ts), (int)date('G', $ts), (int)date('j', $ts), (int)date('n', $ts), (int)date('w', $ts)];
  $ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  $hit = [];
  foreach ($f as $i => $field) {
    if ($i > 4) break;
    $hit[$i] = false;
    foreach (explode(',', $field) as $part) {
      [$range, $step] = array_pad(explode('/', $part, 2), 2, '1');
      [$lo, $hi] = $range === '*' ? $ranges[$i] : array_pad(explode('-', $range, 2), 2, null);
      $hi ??= $step !== '1' ? $ranges[$i][1] : $lo;
      for ($v = (int)$lo; $v <= (int)$hi; $v += max(1, (int)$step)) {
        if ($v === $now[$i] || ($i === 4 && $v === 7 && $now[4] === 0)) $hit[$i] = true;
      }
    }
  }
  $dom = $f[2] !== '*' && $f[2] !== '?';
  $dow = $f[4] !== '*' && $f[4] !== '?';
  $day = $dom && $dow ? ($hit[2] || $hit[4]) : ($hit[2] && $hit[4]);
  return $hit[0] && $hit[1] && $hit[3] && $day;
}

function mm_mover_schedule() {
  $cfg = @parse_ini_file('/boot/config/share.cfg') ?: [];
  return trim($cfg['shareMoverSchedule'] ?? '');
}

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
  // if that is what called us, otherwise something else (the command line, another plugin).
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
  foreach (mm_log_runs($lines) as [$start, $end]) {
    if (!$start || !$end || $start < $keep) continue;
    foreach ($known as $k) if (abs($k - $start) <= 90) continue 2;   // recorded already
    $run = [
      'v' => 1, 'id' => date('Ymd-His', $start), 'start' => $start, 'end' => $end,
      'trigger' => mm_cron_match($schedule, $start) ? 'schedule' : 'other',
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

// --- main -----------------------------------------------------------------------------------

if (realpath($_SERVER['argv'][0] ?? '') !== __FILE__) return;     // included, e.g. by a test
if (isset($opt['sizes'])) {
  mm_fill_sizes();
} elseif (isset($opt['check'])) {
  mm_sync_cron();
  if (mm_mover_running() && !mm_recording()) mm_record('check', 0);
  mm_import_missed();
} else {
  mm_record($opt['trigger'] ?? 'manual', max(0, (int)($opt['wait'] ?? 0)));
}
