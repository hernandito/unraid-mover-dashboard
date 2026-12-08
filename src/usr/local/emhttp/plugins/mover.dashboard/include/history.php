<?php
/* Mover Dashboard: the history of mover runs.
 *
 * Each run is one small gzipped JSON file in appdata (mover.dashboard/history), plus an
 * index of their summaries. include/recorder.php writes them; this file reads them.
 *
 * Over HTTP:
 *   GET                       -> {runs: [summaries, newest first], days, recording, live}
 *   GET ?run=<id>             -> one run in full
 *   GET ?live[=all]           -> the run going on now: speed so far, counts, newest files (or all)
 *   POST action=record        -> start recording now if the mover is running (CSRF-checked)
 *
 * Read-only towards the mover: it never starts, stops or changes it.
 */

const MM_STATE    = '/var/run/mover.dashboard';
const MM_SETTINGS = '/boot/config/plugins/mover.dashboard/settings.cfg';
const MM_PLUGIN   = '/usr/local/emhttp/plugins/mover.dashboard';
const MM_DAYS     = [3, 7, 9, 14, 30];

function mm_settings() {
  $s = @parse_ini_file(MM_SETTINGS) ?: [];
  $days = (int)($s['days'] ?? 9);
  return [
    'menu' => ($s['menu'] ?? 'yes') === 'no' ? 'no' : 'yes',
    'main' => ($s['main'] ?? 'no') === 'yes' ? 'yes' : 'no',
    'days' => in_array($days, MM_DAYS, true) ? $days : 9,
  ];
}

// --- the mover's schedule -----------------------------------------------------------------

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

// When the mover's schedule next starts it (to the minute, within 8 days), or null.
function mm_next_run($from = null) {
  $expr = mm_mover_schedule();
  if (!preg_match('/^\S+(\s+\S+){4}$/', $expr)) return null;
  $t = (intdiv($from ?? time(), 60) + 1) * 60;
  for ($i = 0; $i < 8 * 1440; $i++, $t += 60) if (mm_cron_match($expr, $t)) return $t;
  return null;
}

// --- the cache pools the mover empties ----------------------------------------------------
// Share settings: name => [use (yes|no|only|prefer), pool].
function mm_shares() {
  $out = [];
  foreach (glob('/boot/config/shares/*.cfg') ?: [] as $cfg) {
    $ini = @parse_ini_file($cfg) ?: [];
    $out[basename($cfg, '.cfg')] = [$ini['shareUseCache'] ?? 'no', $ini['shareCachePool'] ?? ''];
  }
  return $out;
}

// Each pool the mover moves from: its size and use, and the shares that stay on it (set to
// "only" or "prefer"). The shares' sizes take a walk through every file, so the recorder's
// 30-minute check measures them every few hours (MM_STATE/pools.json); this reads that.
function mm_pools() {
  $shares = mm_shares();
  $pools = [];
  foreach ($shares as [$use, $pool]) if ($use === 'yes' && $pool && is_dir("/mnt/$pool")) $pools[$pool] = true;
  $sizes = mm_read_json(MM_STATE.'/pools.json', []);
  $out = [];
  foreach (array_keys($pools) as $pool) {
    $total = (float)@disk_total_space("/mnt/$pool");
    $free = (float)@disk_free_space("/mnt/$pool");
    $stays = [];
    foreach ($shares as $name => [$use, $p]) {
      if ($p !== $pool || !in_array($use, ['only', 'prefer'], true) || !is_dir("/mnt/$pool/$name")) continue;
      $stays[] = ['share' => $name, 'bytes' => $sizes['stays'][$pool][$name] ?? null];
    }
    usort($stays, fn($a, $b) => ($b['bytes'] ?? 0) <=> ($a['bytes'] ?? 0));
    $out[] = ['pool' => $pool, 'total' => $total, 'used' => max(0, $total - $free), 'free' => $free, 'stays' => $stays, 'measured' => $sizes['t'] ?? null];
  }
  return $out;
}

// Where the history lives: Docker's appdata folder, read from its pool directly when the
// share is on one (so the recorder's writes don't go through the user-share layer the
// dashboard watches). Null while the array is stopped.
function mm_history_dir() {
  $docker = @parse_ini_file('/boot/config/docker.cfg') ?: [];
  $base = rtrim($docker['DOCKER_APP_CONFIG_PATH'] ?? '/mnt/user/appdata', '/');
  if (preg_match('#^/mnt/user0?/([^/]+)(/.*)?$#', $base, $m)) {
    $share = @parse_ini_file("/boot/config/shares/{$m[1]}.cfg") ?: [];
    $pool = $share['shareCachePool'] ?? '';
    if ($pool && in_array($share['shareUseCache'] ?? '', ['only', 'prefer'], true) && is_dir("/mnt/$pool/{$m[1]}")) {
      $base = "/mnt/$pool/{$m[1]}".($m[2] ?? '');
    }
  }
  if (!is_dir($base)) return null;
  $dir = "$base/mover.dashboard/history";
  return is_dir($dir) || @mkdir($dir, 0755, true) ? $dir : null;
}

function mm_read_json($file, $default = []) {
  $raw = @file_get_contents($file);
  if ($raw !== false && str_ends_with($file, '.gz')) $raw = @gzdecode($raw);
  $data = $raw === false || $raw === null ? null : json_decode($raw, true);
  return is_array($data) ? $data : $default;
}

function mm_write_json($file, $data) {
  $json = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
  if (str_ends_with($file, '.gz')) $json = gzencode($json, 6);
  $tmp = $file.'.'.getmypid();
  return @file_put_contents($tmp, $json) !== false && @rename($tmp, $file);
}

function mm_index($dir) {
  return $dir ? mm_read_json("$dir/index.json") : [];
}

// Save a run and its summary in the index, then drop runs older than the setting.
function mm_save_run($dir, $run) {
  if (!$dir || !mm_write_json("$dir/{$run['id']}.json.gz", $run)) return false;
  $index = array_values(array_filter(mm_index($dir), fn($r) => $r['id'] !== $run['id']));
  $summary = $run;
  unset($summary['samples'], $summary['marks'], $summary['files']);
  $index[] = $summary;
  usort($index, fn($a, $b) => $b['start'] <=> $a['start']);
  $keep = time() - mm_settings()['days'] * 86400;
  $kept = [];
  foreach ($index as $r) {
    if ($r['start'] >= $keep) $kept[] = $r;
    else @unlink("$dir/{$r['id']}.json.gz");
  }
  return mm_write_json("$dir/index.json", $kept);
}

function mm_mover_running() {
  $pid = trim((string)@file_get_contents('/var/run/mover.pid'));
  return $pid !== '' && ctype_digit($pid) && is_dir("/proc/$pid")
    && str_contains((string)@file_get_contents("/proc/$pid/cmdline"), 'mover');
}

function mm_recording() {
  $pid = trim((string)@file_get_contents(MM_STATE.'/recorder.pid'));
  return $pid !== '' && ctype_digit($pid) && is_dir("/proc/$pid")
    && str_contains((string)@file_get_contents("/proc/$pid/cmdline"), 'recorder.php');
}

function mm_start_recorder($trigger) {
  if (mm_recording()) return;
  exec('/usr/bin/php '.escapeshellarg(MM_PLUGIN.'/include/recorder.php').' --trigger '.escapeshellarg($trigger).' --wait 60 > /dev/null 2>&1 &');
}

// --- the mover's own log ---------------------------------------------------------------
// With mover logging on, it writes "mover: started", one line per file and "mover: finished"
// to the syslog (tag "move"). Each file line ends in Success or the system's error text.

function mm_log_time($stamp, $now) {
  $t = strtotime($stamp);
  if ($t && $t > $now + 86400) $t = strtotime('-1 year', $t);
  return $t ?: null;
}

function mm_log_lines() {
  $lines = [];
  exec("grep -h ' move: ' /var/log/syslog.1 /var/log/syslog 2>/dev/null", $lines);
  return $lines;
}

// [[start, end|null], ...] for the runs the log shows, oldest first.
function mm_log_runs($lines = null) {
  $now = time();
  $runs = [];
  foreach ($lines ?? mm_log_lines() as $line) {
    if (!preg_match('/^(\w{3}\s+\d+ \d\d:\d\d:\d\d) \S+ move: mover: (started|finished)/', $line, $m)) continue;
    $t = mm_log_time($m[1], $now);
    if ($m[2] === 'started') $runs[] = [$t, null];
    elseif ($runs && end($runs)[1] === null) $runs[array_key_last($runs)][1] = $t;
  }
  return $runs;
}

// The files the log shows between two times, oldest first: {t, rel, share, pool, result,
// error, disk, size}. result: moved | exists (already on the array, so left on the pool) |
// skipped (in use) | failed. disk and size are filled in by the recorder.
function mm_log_files($from, $to, $lines = null) {
  $now = time();
  $files = [];
  foreach ($lines ?? mm_log_lines() as $line) {
    if (!preg_match('/^(\w{3}\s+\d+ \d\d:\d\d:\d\d) \S+ move: (move|skip): (\/mnt\/.*)$/', $line, $m)) continue;
    $t = mm_log_time($m[1], $now);
    if ($t < $from || $t > $to) continue;
    $rest = $m[3];
    $error = '';
    if ($m[2] === 'skip') { $path = $rest; $result = 'skipped'; }
    elseif (str_ends_with($rest, ' Success')) { $path = substr($rest, 0, -8); $result = 'moved'; }
    elseif (str_ends_with($rest, ' File exists')) { $path = substr($rest, 0, -12); $result = 'exists'; }
    elseif (preg_match('/^(\/mnt\/.*?) ([A-Z][a-z]+(?: [a-z\/]+)*)$/', $rest, $e)) { $path = $e[1]; $result = 'failed'; $error = $e[2]; }
    else continue;
    if (!preg_match('#^/mnt/([^/]+)/([^/]+)/(.+)$#', $path, $p)) continue;
    $files[] = ['t' => $t, 'rel' => "{$p[2]}/{$p[3]}", 'share' => $p[2], 'pool' => $p[1],
      'result' => $result, 'error' => $error, 'disk' => null, 'size' => null];
  }
  return $files;
}

// Fill in the drive each moved file went to and its size. Unraid's user-share layer says
// which drive holds a file (system.LOCATION), so the other drives aren't searched. Files
// the recorder saw being copied already carry both.
function mm_lookup(&$files, $seen = [], $max = 5000) {
  $n = 0;
  foreach ($files as &$f) {
    if ($f['result'] !== 'moved') continue;
    $rel = preg_replace('#^[^/]+/#', '', $f['rel']);
    if (isset($seen[$rel])) { $f['disk'] = $seen[$rel]['disk']; $f['size'] = $seen[$rel]['size']; }
    if ($f['disk'] && preg_match('/^disk\d+$/', $f['disk']) && $f['size'] !== null) continue;
    $f['disk'] = $f['size'] = null;
    if (++$n > $max) continue;
    $user = "/mnt/user/{$f['rel']}";
    if (!is_file($user)) continue;                                   // gone or renamed since
    $loc = $f['disk'] ?: trim((string)shell_exec('getfattr --absolute-names --only-values -n system.LOCATION '.escapeshellarg($user).' 2>/dev/null'));
    // A file the mover moved is on an array drive. If it is on a pool now, it has been
    // written again since (a nightly backup, say): that copy says nothing about the run.
    if (!preg_match('/^disk\d+$/', $loc)) { $f['disk'] = $f['size'] = null; continue; }
    $f['disk'] = $loc;
    $f['size'] ??= (int)filesize($user);
  }
  unset($f);
}

// Totals for a run's file list and speed samples.
function mm_totals(&$run) {
  $t = ['files' => 0, 'moved' => 0, 'movedBytes' => 0, 'exists' => 0, 'skipped' => 0, 'failed' => 0, 'sized' => true, 'unsized' => 0];
  $shares = $pools = $disks = [];
  foreach ($run['files'] as $f) {
    $t['files']++;
    $t[$f['result']]++;
    $shares[$f['share']] = true;
    if (!empty($f['pool'])) $pools[$f['pool']] = true;
    if ($f['result'] !== 'moved') continue;
    if ($f['size'] === null) $t['unsized']++;
    $t['movedBytes'] += (int)$f['size'];
    if ($f['disk']) $disks[$f['disk']] = ($disks[$f['disk']] ?? 0) + (int)$f['size'];
  }
  // Sizes count as known when most moved files still have one (a few may be gone since).
  $t['sized'] = $t['moved'] > 0 ? $t['unsized'] <= $t['moved'] / 2 : true;
  arsort($disks);
  $run['totals'] = $t;
  $run['shares'] = array_keys($shares);
  $run['pools'] = array_keys($pools);
  $run['disks'] = $disks;
  $writing = array_filter(array_column($run['samples'] ?? [], 1), fn($w) => $w >= 1);
  $run['peak'] = $writing ? round(max($writing), 1) : null;
  $run['avg'] = $writing ? round(array_sum($writing) / count($writing), 1) : null;
}

// --- HTTP ----------------------------------------------------------------------------------

if (PHP_SAPI !== 'cli' && basename($_SERVER['SCRIPT_FILENAME'] ?? '') === 'history.php') {
  header('Content-Type: application/json');
  header('Cache-Control: no-store');
  $dir = mm_history_dir();

  if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'POST') {
    if (($_POST['action'] ?? '') === 'record') {
      $trigger = ($_POST['trigger'] ?? '') === 'manual' ? 'manual' : 'page';
      if ($trigger === 'manual') {
        // The Move button: it reaches us at the same moment Unraid starts the mover, usually
        // a moment before the mover is running. Note the click, and start the recorder anyway:
        // it waits up to a minute for the mover. Whichever recorder ends up recording the run
        // reads the note, so the run is marked "with the Move button" either way.
        @file_put_contents(MM_STATE.'/move-click', (string)time());
        mm_start_recorder('manual');
      } elseif (mm_mover_running()) {
        mm_start_recorder('page');
      }
    }
    echo json_encode(['recording' => mm_recording() || mm_mover_running()]);
    exit;
  }

  if (isset($_GET['live'])) {
    if (!mm_mover_running()) { echo json_encode(['running' => false]); exit; }
    $start = (int)@filemtime('/var/run/mover.pid') ?: time();
    $rec = mm_recording() ? mm_read_json(MM_STATE.'/run-live.json', []) : [];
    $files = mm_log_files($start - 5, time() + 5);
    $counts = ['files' => count($files), 'moved' => 0, 'exists' => 0, 'skipped' => 0, 'failed' => 0];
    foreach ($files as $f) $counts[$f['result']]++;
    $newest = array_reverse($files);
    echo json_encode([
      'running' => true, 'start' => $start, 'recording' => mm_recording(),
      'samples' => $rec['samples'] ?? [], 'marks' => $rec['marks'] ?? [],
      // When each file finished (seconds from the start), for the files-per-second line.
      'times' => array_map(fn($f) => max(0, $f['t'] - $start), $files),
      'counts' => $counts, 'files' => $_GET['live'] === 'all' ? $newest : array_slice($newest, 0, 10),
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
  }

  if (isset($_GET['run'])) {
    $id = (string)$_GET['run'];
    if (!preg_match('/^\d{8}-\d{6}$/', $id) || !$dir || !is_file("$dir/$id.json.gz")) {
      http_response_code(404);
      echo json_encode(['error' => 'That run is no longer in the history.']);
      exit;
    }
    echo json_encode(mm_read_json("$dir/$id.json.gz"), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
  }

  // Of the last run's files left on the pool (on both cache and array, or in use), how many
  // are still there now. Only the pool is looked at, so no array drive wakes up.
  $index = mm_index($dir);
  $still = null;
  if ($index && is_file("$dir/{$index[0]['id']}.json.gz")) {
    $still = ['exists' => 0, 'skipped' => 0];
    foreach (mm_read_json("$dir/{$index[0]['id']}.json.gz")['files'] ?? [] as $f) {
      if (isset($still[$f['result']]) && is_file("/mnt/{$f['pool']}/{$f['rel']}")) $still[$f['result']]++;
    }
  }

  // What is waiting on the pools for the mover, by folder ("Media/mysqlbackup/daily"), biggest
  // first: so "new since the last run" can say what it is. Pools only (fast, nothing wakes up).
  $pending = [];
  foreach (glob('/boot/config/shares/*.cfg') ?: [] as $cfg) {
    $ini = @parse_ini_file($cfg) ?: [];
    $share = basename($cfg, '.cfg');
    $pool = $ini['shareCachePool'] ?? '';
    if (($ini['shareUseCache'] ?? '') !== 'yes' || !$pool || !is_dir("/mnt/$pool/$share")) continue;
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator("/mnt/$pool/$share", FilesystemIterator::SKIP_DOTS),
      RecursiveIteratorIterator::LEAVES_ONLY, RecursiveIteratorIterator::CATCH_GET_CHILD);
    foreach ($it as $file) {
      if (!$file->isFile()) continue;
      $parts = explode('/', substr($file->getPath(), strlen("/mnt/$pool/")));
      $key = implode('/', array_slice($parts, 0, 3));
      $pending[$key] ??= ['folder' => $key, 'files' => 0, 'bytes' => 0];
      $pending[$key]['files']++;
      $pending[$key]['bytes'] += $file->getSize();
    }
  }
  usort($pending, fn($a, $b) => $b['bytes'] <=> $a['bytes']);

  $measured = mm_read_json(MM_STATE.'/pools.json', []);
  // The shares' sizes take a few seconds to measure: when the last measure is over 5 minutes
  // old, start a new one in the background and answer with the last one now (the page asks
  // again shortly for the new numbers).
  if (($measured['t'] ?? 0) < time() - 300 && !mm_mover_running())
    exec('/usr/bin/php '.escapeshellarg(MM_PLUGIN.'/include/recorder.php').' --measure > /dev/null 2>&1 &');
  echo json_encode([
    'next' => mm_next_run(),                         // when the schedule next starts the mover
    'pools' => mm_pools(),                           // space on the pools it empties, and what stays there
    'checkSec' => $measured['check'] ?? null,        // seconds the in-use check takes per file, measured
    'measured' => $measured['t'] ?? null,            // when the shares' sizes were measured
    'pending' => array_slice($pending, 0, 5),
    'still' => $still,
    'runs' => $index,
    'days' => mm_settings()['days'],
    'dir' => $dir,
    'recording' => mm_recording(),
    'live' => mm_recording() ? mm_read_json(MM_STATE.'/run-live.json', null) : null,
  ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
}
