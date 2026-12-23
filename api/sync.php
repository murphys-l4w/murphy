<?php
// ── Murphy shared-room API (single endpoint, InfinityFree-friendly) ──
// GET  ?code=ROOM_CODE                      → current shared state
// POST {code, clientId, name, action, ...}  → apply action, return state
// Storage: data/state.json with flock() — perfect for 2 users, no DB setup.
declare(strict_types=1);

require __DIR__ . '/../config.php';

$STATE_FILE = __DIR__ . '/../data/state.json';
$TRACK_FIELDS = ['id','title','artist','album','cover','durationSec','videoId','pageUrl','link','source','artistId','albumId','extId'];

function out($data, int $status = 200): void {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('X-Content-Type-Options: nosniff');
    echo json_encode($data);
    exit;
}
function cleanTrack($t): ?array {
    global $TRACK_FIELDS;
    if (!is_array($t) || empty($t['id'])) return null;
    $out = [];
    foreach ($TRACK_FIELDS as $f) {
        if (array_key_exists($f, $t)) {
            $v = $t[$f];
            $out[$f] = is_string($v) ? mb_substr(strip_tags($v), 0, 600) : $v;
        }
    }
    $out['title'] = $out['title'] ?? 'Unknown';
    $out['artist'] = $out['artist'] ?? 'Unknown artist';
    return $out;
}
function cleanText($s, int $max): string {
    return mb_substr(trim(strip_tags((string)($s ?? ''))), 0, $max);
}
function defaultState(): array {
    return [
        'seq' => 0,
        'track' => null,          // currently loaded track (incl. videoId)
        'status' => 'stopped',    // playing | paused | stopped
        'positionSec' => 0,
        'anchorAt' => 0,          // server ms epoch when positionSec was set
        'queue' => [],
        'qIndex' => -1,
        'shuffle' => false,
        'repeat' => 0,
        'album' => [],            // THE one shared album
        'notes' => [],            // noteKey => [{id,authorId,authorName,text,createdAt,updatedAt}]
        'history' => [],
        'users' => [],            // clientId => {name,lastSeen,mic} — presence only
        'signals' => [],          // toClientId => [{id,from,payload,at}] — WebRTC voice signaling, pruned
        'lastActorId' => null,
        'lastActorName' => null,
        'lastAction' => null,
        'updatedAt' => 0,
    ];
}
function loadStateLocked(string $file): array {
    $h = fopen($file, 'c+');
    if ($h === false) out(['error' => 'state file is not writable — check data/ folder permissions on the host'], 500);
    flock($h, LOCK_EX);
    rewind($h);
    $raw = stream_get_contents($h);
    $state = $raw ? json_decode($raw, true) : null;
    if (!is_array($state)) $state = defaultState();
    $state += defaultState();
    // drop fields from the old live-screen build (page view / selection / typing)
    unset($state['view'], $state['viewBy'], $state['selection'], $state['selectionBy']);
    return [$state, $h];
}
function saveState($h, array $state): void {
    $state['updatedAt'] = nowMs();
    rewind($h);
    ftruncate($h, 0);
    fwrite($h, json_encode($state));
    fflush($h);
    flock($h, LOCK_UN);
    fclose($h);
}
function nowMs(): int { return (int)round(microtime(true) * 1000); }
function pruneSignals(array &$state): void {
    if (!isset($state['signals']) || !is_array($state['signals'])) { $state['signals'] = []; return; }
    $cut = time() - 120;   // a call-setup message is useless after two minutes
    foreach ($state['signals'] as $to => $list) {
        $list = is_array($list)
            ? array_values(array_filter($list, fn($m) => is_array($m) && (int)($m['at'] ?? 0) >= $cut))
            : [];
        if ($list) $state['signals'][$to] = array_slice($list, -40);
        else unset($state['signals'][$to]);
    }
}
function trackKey($t): string { return is_array($t) && !empty($t['id']) ? (string)$t['id'] : ''; }
function touchUser(array &$state, string $clientId, string $name): void {
    $u = $state['users'][$clientId] ?? ['name' => $name];
    $u['name'] = $name !== '' ? $name : ($u['name'] ?? 'Guest');
    $u['lastSeen'] = time();
    unset($u['view'], $u['typing'], $u['selection']);
    $state['users'][$clientId] = $u;
    // prune long-gone users
    foreach ($state['users'] as $id => $usr) {
        if (time() - (int)($usr['lastSeen'] ?? 0) > 120) unset($state['users'][$id]);
    }
}
function presentState(array $state): array {
    $now = time();
    $users = [];
    foreach (($state['users'] ?? []) as $id => $u) {
        if ($now - (int)($u['lastSeen'] ?? 0) <= 15) {
            $users[$id] = ['name' => (string)($u['name'] ?? 'Guest'), 'lastSeen' => (int)($u['lastSeen'] ?? 0), 'mic' => !empty($u['mic'])];
        }
    }
    $state['users'] = $users;
    $state['serverNow'] = nowMs();
    return $state;
}

// ── auth: shared room code on every request ──
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$body = [];
if ($method === 'POST') {
    $raw = file_get_contents('php://input');
    $body = $raw ? (json_decode($raw, true) ?? []) : [];
    $code = (string)($body['code'] ?? '');
} elseif ($method === 'GET') {
    $code = (string)($_GET['code'] ?? '');
} else {
    out(['error' => 'method not allowed'], 405);
}
if (!hash_equals((string)ROOM_CODE, $code)) {
    out(['error' => 'wrong room code'], 403);
}
if (defined('ROOM_CODE') && strpos(ROOM_CODE, 'CHANGE_ME') === 0 && $method === 'POST') {
    // still appended below as a warning flag in responses; auth already passed only if code matched placeholder
}

[$state, $h] = loadStateLocked($STATE_FILE);
$clientId = cleanText($body['clientId'] ?? '', 64);
$name = cleanText($body['name'] ?? '', 30);
$action = cleanText($body['action'] ?? '', 32);
// only the two of you can be in this room (case-insensitive, stored in its exact spelling)
$ALLOWED_NAMES = defined('ALLOWED_NAMES') ? ALLOWED_NAMES : ['ravenSapling', 'caseyTree'];
$canonicalName = null;
foreach ($ALLOWED_NAMES as $allowed) { if (strcasecmp((string)$allowed, $name) === 0) { $canonicalName = (string)$allowed; break; } }
if ($method === 'POST' && $canonicalName === null) {
    flock($h, LOCK_UN); fclose($h);
    out(['error' => 'only ' . implode(' and ', $ALLOWED_NAMES) . ' can join this room'], 403);
}
if ($canonicalName !== null) $name = $canonicalName;
$seqChanged = false;
$respExtra = [];

if ($method === 'GET') {
    // read-only; release lock quickly
    $snap = presentState($state);
    flock($h, LOCK_UN); fclose($h);
    out($snap);
}

// POST: identity is required for actions
if ($clientId === '') { flock($h, LOCK_UN); fclose($h); out(['error' => 'missing clientId'], 400); }
touchUser($state, $clientId, $name);

switch ($action) {
    case 'heartbeat':
    case 'join':
        break; // presence only — no seq bump

    // retired live-screen actions: accept as no-ops so cached old clients
    // don't error while their browsers update
    case 'view':
    case 'selection':
        break;

    case 'mic':   // presence flag only (shown next to your name) — no seq bump
        $state['users'][$clientId]['mic'] = !empty($body['on']);
        break;

    case 'rtc_signal': {   // WebRTC signaling relay (hello/offer/answer/ICE) for the voice toggle
        $to = cleanText($body['to'] ?? '', 64);
        $payload = is_string($body['payload'] ?? null) ? (string)$body['payload'] : '';
        if ($to !== '' && $to !== $clientId && $payload !== '' && strlen($payload) <= 20000) {
            $inbox = $state['signals'][$to] ?? [];
            $inbox[] = ['id' => bin2hex(random_bytes(6)), 'from' => $clientId, 'payload' => $payload, 'at' => time()];
            $state['signals'][$to] = array_slice($inbox, -40);
        }
        pruneSignals($state);
        break;   // no seq bump: voice setup must not re-render the music UI
    }

    case 'rtc_ack': {   // drop signaling messages I already handled
        $ids = [];
        if (is_array($body['ids'] ?? null)) foreach ($body['ids'] as $x) { $x = cleanText($x, 40); if ($x !== '') $ids[] = $x; }
        $mine = $state['signals'][$clientId] ?? [];
        if ($ids && $mine) {
            $mine = array_values(array_filter($mine, fn($m) => !in_array($m['id'] ?? '', $ids, true)));
            if ($mine) $state['signals'][$clientId] = $mine; else unset($state['signals'][$clientId]);
        }
        pruneSignals($state);
        break;
    }

    case 'play':
    case 'next':
    case 'prev':
    case 'jump': {
        $track = cleanTrack($body['track'] ?? null);
        if (!$track) { saveState($h, $state); out(presentState($state) + ['error' => 'bad track']); }
        // stale-action guard: auto-advance based on an old track must not skip the new one
        if (!empty($body['expectedKey']) && trackKey($state['track']) !== (string)$body['expectedKey']) {
            saveState($h, $state);
            out(presentState($state) + ['stale' => true]);
        }
        if (isset($body['queue']) && is_array($body['queue'])) {
            $q = [];
            foreach ($body['queue'] as $t) { $ct = cleanTrack($t); if ($ct) $q[] = $ct; }
            $state['queue'] = array_slice($q, 0, 200);
        }
        if (isset($body['qIndex'])) $state['qIndex'] = (int)$body['qIndex'];
        $state['track'] = $track;
        $state['status'] = 'playing';
        $state['positionSec'] = 0;
        $state['anchorAt'] = nowMs();
        // history (dedupe by track id, most recent first, cap 50)
        $hist = array_values(array_filter($state['history'], fn($x) => trackKey($x) !== trackKey($track)));
        array_unshift($hist, $track);
        $state['history'] = array_slice($hist, 0, 50);
        $seqChanged = true;
        break;
    }

    case 'pause':
    case 'resume':
    case 'seek': {
        // a delayed transport action must not pause/seek a newer track
        $trackId = (string)($body['trackId'] ?? '');
        if ($trackId !== '' && trackKey($state['track']) !== $trackId) break;
        if ($action === 'pause') {
            $state['status'] = 'paused';
            $state['positionSec'] = max(0, (float)($body['positionSec'] ?? 0));
        } elseif ($action === 'resume') {
            $state['status'] = 'playing';
            $state['positionSec'] = max(0, (float)($body['positionSec'] ?? $state['positionSec'] ?? 0));
        } else {
            $state['positionSec'] = max(0, (float)($body['positionSec'] ?? 0));
        }
        $state['anchorAt'] = nowMs();
        $seqChanged = true;
        break;
    }

    case 'queue_add': {
        $t = cleanTrack($body['track'] ?? null);
        if ($t) {
            $state['queue'][] = $t;
            if (count($state['queue']) > 200) $state['queue'] = array_slice($state['queue'], -200);
            $seqChanged = true;
        }
        break;
    }
    case 'queue_remove': {
        $i = (int)($body['index'] ?? -1);
        if ($i >= 0 && $i < count($state['queue'])) {
            $wasCurrent = ($i === (int)$state['qIndex']);
            array_splice($state['queue'], $i, 1);
            if ($i < (int)$state['qIndex']) $state['qIndex']--;
            if ($wasCurrent) {
                $state['track'] = null; $state['status'] = 'stopped';
                $state['positionSec'] = 0; $state['anchorAt'] = nowMs();
                $state['qIndex'] = -1;
            }
            $seqChanged = true;
        }
        break;
    }
    case 'queue_clear':
        $state['queue'] = []; $state['qIndex'] = -1;
        $seqChanged = true;
        break;

    case 'shuffle':
        $state['shuffle'] = !empty($body['value']);
        $seqChanged = true;
        break;
    case 'repeat':
        $state['repeat'] = max(0, min(2, (int)($body['value'] ?? 0)));
        $seqChanged = true;
        break;

    case 'album_add': {
        $t = cleanTrack($body['track'] ?? null);
        if ($t && !in_array(trackKey($t), array_map('trackKey', $state['album']), true)) {
            $state['album'][] = $t; $seqChanged = true;
        }
        break;
    }
    case 'album_remove': {
        $id = (string)($body['trackId'] ?? '');
        $before = count($state['album']);
        $state['album'] = array_values(array_filter($state['album'], fn($x) => trackKey($x) !== $id));
        if (count($state['album']) !== $before) $seqChanged = true;
        break;
    }

    case 'note_add': {
        $key = cleanText($body['noteKey'] ?? '', 200);
        $text = mb_substr(trim((string)($body['text'] ?? '')), 0, 500); // rendered escaped client-side
        if ($key !== '' && $text !== '') {
            $state['notes'][$key][] = [
                'id' => bin2hex(random_bytes(8)),
                'authorId' => $clientId,
                'authorName' => $name !== '' ? $name : 'Guest',
                'text' => $text,
                'createdAt' => time(),
                'updatedAt' => time(),
            ];
            $seqChanged = true;
        }
        break;
    }
    case 'note_edit':
    case 'note_delete': {
        $key = (string)($body['noteKey'] ?? '');
        $noteId = (string)($body['noteId'] ?? '');
        $found = false; $mine = false;
        foreach (($state['notes'][$key] ?? []) as $n) {
            if ($n['id'] === $noteId) { $found = true; $mine = (($n['authorId'] ?? '') === $clientId); break; }
        }
        if (!$found) { saveState($h, $state); out(presentState($state) + ['error' => 'note not found']); }
        if (!$mine) { saveState($h, $state); out(presentState($state) + ['error' => 'only the author can ' . ($action === 'note_edit' ? 'edit' : 'delete') . ' this note'], 403); }
        if ($action === 'note_edit') {
            foreach ($state['notes'][$key] as &$n) {
                if ($n['id'] === $noteId) { $n['text'] = mb_substr(trim((string)($body['text'] ?? '')), 0, 500); $n['updatedAt'] = time(); }
            }
            unset($n);
        } else {
            $state['notes'][$key] = array_values(array_filter($state['notes'][$key], fn($n) => $n['id'] !== $noteId));
            if (!$state['notes'][$key]) unset($state['notes'][$key]);
        }
        $seqChanged = true;
        break;
    }

    default:
        saveState($h, $state);
        out(presentState($state) + ['error' => 'unknown action: ' . $action], 400);
}

if ($seqChanged) {
    $state['seq'] = (int)($state['seq'] ?? 0) + 1;
    $state['lastActorId'] = $clientId;
    $state['lastActorName'] = $name;
    $state['lastAction'] = $action;
}
pruneSignals($state);
$snap = presentState($state);
saveState($h, $state);
out($snap + $respExtra);
