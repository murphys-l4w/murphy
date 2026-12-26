<?php
// ── Murphy shared-room API (single endpoint, InfinityFree-friendly) ──
// GET  ?token=TOKEN | ?code=ROOM_CODE        → current shared state
// POST {token | code, clientId, name, action, ...} → apply action, return state
// POST {action:'create_room'|'claim_room'|'login', ...} → couple accounts (no room needed)
// Storage: data/state.json with flock() — perfect for 2 users, no DB setup.
declare(strict_types=1);

require __DIR__ . '/../config.php';

$STATE_FILE = __DIR__ . '/../data/state.json';
$ROOMS_DIR = __DIR__ . '/../data/rooms';   // one JSON per couple's room (accounts)
$RL_DIR = __DIR__ . '/../data/ratelimit';  // simple per-IP auth throttle files
$TRACK_FIELDS = ['id','title','artist','album','cover','durationSec','videoId','pageUrl','link','source','artistId','albumId','extId'];

function out($data, int $status = 200): void {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
    header('Cache-Control: no-store, max-age=0');
    echo json_encode($data);
    exit;
}
// ── simple file-based per-IP throttle for auth-sensitive actions ──
function clientIp(): string {
    return (string)($_SERVER['REMOTE_ADDR'] ?? 'unknown');
}
function rateFile(string $bucket): string {
    global $RL_DIR;
    if (!is_dir($RL_DIR)) @mkdir($RL_DIR, 0775, true);
    return $RL_DIR . '/' . hash('sha256', clientIp() . '|' . $bucket) . '.json';
}
function rateBlocked(string $bucket, int $max, int $window): bool {
    $raw = @file_get_contents(rateFile($bucket));
    $d = $raw ? json_decode($raw, true) : null;
    if (!is_array($d)) return false;
    if ((int)($d['first'] ?? 0) <= time() - $window) return false;
    return (int)($d['count'] ?? 0) >= $max;
}
function rateGuard(string $bucket, int $max, int $window): void {
    if (rateBlocked($bucket, $max, $window)) out(['error' => 'too many attempts — wait a few minutes and try again'], 429);
}
function rateFail(string $bucket, int $window): void {
    $h = @fopen(rateFile($bucket), 'c+');
    if ($h === false) return;
    if (flock($h, LOCK_EX)) {
        $raw = stream_get_contents($h);
        $d = $raw ? json_decode($raw, true) : null;
        if (!is_array($d)) $d = ['count' => 0, 'first' => 0];
        if ((int)($d['first'] ?? 0) <= time() - $window) $d = ['count' => 0, 'first' => time()];
        if (empty($d['first'])) $d['first'] = time();
        $d['count'] = (int)($d['count'] ?? 0) + 1;
        rewind($h); ftruncate($h, 0); fwrite($h, json_encode($d)); fflush($h);
        flock($h, LOCK_UN);
    }
    fclose($h);
}
function rateClear(string $bucket): void {
    $f = rateFile($bucket);
    if (is_file($f)) @unlink($f);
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

// ── room accounts: a couple's room with two usernames and their own passkeys ──
function roomPath(string $id): string {
    global $ROOMS_DIR;
    if (!is_dir($ROOMS_DIR)) @mkdir($ROOMS_DIR, 0775, true);
    return $ROOMS_DIR . '/' . preg_replace('/[^a-f0-9]/', '', strtolower($id)) . '.json';
}
function loadRoomLocked(string $file): array {
    $h = fopen($file, 'c+');
    if ($h === false) out(['error' => 'room file is not writable — check data/ permissions on the host'], 500);
    flock($h, LOCK_EX);
    rewind($h);
    $raw = stream_get_contents($h);
    $room = $raw ? json_decode($raw, true) : null;
    if (!is_array($room) || empty($room['users'])) { flock($h, LOCK_UN); fclose($h); out(['error' => 'room not found'], 404); }
    $room += ['id' => '', 'authSecret' => '', 'users' => [], 'state' => defaultState()];
    $room['state'] = ($room['state'] ?? []) + defaultState();
    unset($room['state']['view'], $room['state']['viewBy'], $room['state']['selection'], $room['state']['selectionBy']);
    return [$room, $h];
}
function saveRoom($h, array $room): void {
    $room['state']['updatedAt'] = nowMs();
    rewind($h); ftruncate($h, 0);
    fwrite($h, json_encode($room));
    fflush($h);
    flock($h, LOCK_UN);
    fclose($h);
}
function makeToken(array $room, string $name): string {
    $exp = time() + 60 * 60 * 24 * 30;   // one login, remembered for a month
    $ver = 0;
    foreach (($room['users'] ?? []) as $u) if (strcasecmp((string)($u['name'] ?? ''), $name) === 0) { $ver = (int)($u['tokenVersion'] ?? 0); break; }
    $msg = $room['id'] . '|' . $name . '|' . $exp . '|' . $ver;
    return $msg . '|' . hash_hmac('sha256', $msg, $room['authSecret']);
}
function verifyToken(string $token): ?array {
    $parts = explode('|', $token);
    if (count($parts) === 4) {              // tokens issued before v5.5 count as version 0
        [$roomId, $name, $exp, $sig] = $parts;
        $ver = 0;
        $signed = $roomId . '|' . $name . '|' . $exp;
    } elseif (count($parts) === 5) {
        [$roomId, $name, $exp, $ver, $sig] = $parts;
        $ver = (int)$ver;
        $signed = $roomId . '|' . $name . '|' . $exp . '|' . $ver;
    } else return null;
    if ((int)$exp < time()) return null;
    $file = roomPath($roomId);
    if (!is_file($file)) return null;
    $room = json_decode((string)@file_get_contents($file), true);
    if (!is_array($room) || empty($room['authSecret'])) return null;
    if (!hash_equals(hash_hmac('sha256', $signed, $room['authSecret']), $sig)) return null;
    foreach (($room['users'] ?? []) as $u) {
        if (strcasecmp((string)($u['name'] ?? ''), $name) === 0) {
            if ((int)($u['tokenVersion'] ?? 0) !== $ver) return null;
            return [$roomId, (string)$u['name']];
        }
    }
    return null;
}
function findUserRoom(string $name): ?array {
    global $ROOMS_DIR;
    foreach (glob($ROOMS_DIR . '/*.json') ?: [] as $f) {
        $room = json_decode((string)@file_get_contents($f), true);
        if (!is_array($room)) continue;
        foreach (($room['users'] ?? []) as $u) if (strcasecmp((string)($u['name'] ?? ''), $name) === 0) return [$f, $room, $u];
    }
    return null;
}
function validPasskey($p): bool {
    return is_string($p) && strlen($p) >= 8 && strlen($p) <= 100;
}
function cleanTwoUsers($users): array {
    if (!is_array($users) || count($users) !== 2) out(['error' => 'two usernames and their passkeys are required'], 400);
    $clean = [];
    foreach (array_values($users) as $u) {
        $n = trim((string)($u['name'] ?? ''));
        $p = (string)($u['passkey'] ?? '');
        if (!preg_match('/^[A-Za-z0-9._-]{2,20}$/', $n)) out(['error' => 'usernames: 2-20 letters, numbers, dot, dash or underscore'], 400);
        if (!validPasskey($p)) out(['error' => 'each passkey needs at least 8 characters'], 400);
        $clean[] = ['name' => $n, 'passkey' => $p];
    }
    if (strcasecmp($clean[0]['name'], $clean[1]['name']) === 0) out(['error' => 'the two usernames must be different'], 400);
    return $clean;
}
function newRecoveryCode(): string {
    $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 32 chars, no 0/O/1/I
    $bytes = random_bytes(16);
    $raw = '';
    for ($i = 0; $i < 16; $i++) $raw .= $alphabet[ord($bytes[$i]) % 32];
    return implode('-', str_split($raw, 4));
}
function normalizeRecoveryCode(string $code): string {
    return preg_replace('/[^A-Z0-9]/', '', strtoupper(trim($code))) ?? '';
}
function roomUserIndex(array $room, string $name): ?int {
    foreach (($room['users'] ?? []) as $i => $u) if (strcasecmp((string)($u['name'] ?? ''), $name) === 0) return (int)$i;
    return null;
}
function makeRoom(array $clean, array $state, bool $claimed = false): array {
    $room = ['id' => bin2hex(random_bytes(8)), 'createdAt' => time(), 'authSecret' => bin2hex(random_bytes(32)), 'users' => [], 'state' => $state];
    if ($claimed) $room['claimed'] = true;
    foreach ($clean as $c) $room['users'][] = ['name' => $c['name'], 'hash' => password_hash($c['passkey'], PASSWORD_DEFAULT), 'tokenVersion' => 0, 'createdAt' => time()];
    return $room;
}
function findClaimedRoom(): ?array {
    global $ROOMS_DIR;
    foreach (glob($ROOMS_DIR . '/*.json') ?: [] as $f) {
        $room = json_decode((string)@file_get_contents($f), true);
        if (is_array($room) && !empty($room['claimed'])) return [$f, $room];
    }
    return null;
}
function accountCreate(array $body): void {
    global $ROOMS_DIR;
    rateGuard('create_room', 10, 3600);
    rateFail('create_room', 3600);
    $clean = cleanTwoUsers($body['users'] ?? null);
    if (!is_dir($ROOMS_DIR)) @mkdir($ROOMS_DIR, 0775, true);
    foreach ($clean as $c) if (findUserRoom($c['name'])) out(['error' => 'username ' . $c['name'] . ' is already taken'], 409);
    $clientId = cleanText($body['clientId'] ?? '', 64) ?: bin2hex(random_bytes(8));
    $recovery = newRecoveryCode();
    $room = makeRoom($clean, defaultState());
    $room['recoveryHash'] = password_hash(normalizeRecoveryCode($recovery), PASSWORD_DEFAULT);
    touchUser($room['state'], $clientId, $room['users'][0]['name']);
    $token = makeToken($room, $room['users'][0]['name']);
    $snap = presentState($room['state']);
    if (file_put_contents(roomPath($room['id']), json_encode($room), LOCK_EX) === false) out(['error' => 'could not save the room on the host'], 500);
    out(['roomId' => $room['id'], 'name' => $room['users'][0]['name'], 'token' => $token, 'clientId' => $clientId, 'state' => $snap, 'recoveryCode' => $recovery]);
}
// Move the classic single room (shared ROOM_CODE + data/state.json) into a
// two-passkey account room. The old state.json is copied, never overwritten.
function accountClaim(array $body): void {
    global $ROOMS_DIR, $STATE_FILE;
    rateGuard('claim_room', 10, 600);
    $code = (string)($body['code'] ?? '');
    if (!defined('ROOM_CODE') || strpos((string)ROOM_CODE, 'CHANGE_ME') === 0 || !hash_equals((string)ROOM_CODE, $code)) {
        rateFail('claim_room', 600);
        out(['error' => 'wrong room code'], 403);
    }
    $clean = cleanTwoUsers($body['users'] ?? null);
    $clientId = cleanText($body['clientId'] ?? '', 64) ?: bin2hex(random_bytes(8));
    if (!is_dir($ROOMS_DIR)) @mkdir($ROOMS_DIR, 0775, true);
    $lock = fopen($ROOMS_DIR . '/.claim.lock', 'c');
    if ($lock === false) out(['error' => 'could not save the room on the host'], 500);
    flock($lock, LOCK_EX);
    if (findClaimedRoom()) {
        flock($lock, LOCK_UN); fclose($lock);
        out(['error' => 'this room has already been claimed — log in with your username and passkey'], 409);
    }
    foreach ($clean as $c) if (findUserRoom($c['name'])) {
        flock($lock, LOCK_UN); fclose($lock);
        out(['error' => 'username ' . $c['name'] . ' is already taken'], 409);
    }
    if (is_file($STATE_FILE)) {
        [$state, $h] = loadStateLocked($STATE_FILE);
        flock($h, LOCK_UN); fclose($h);   // read-only copy of the existing room's queue/notes/history
    } else {
        $state = defaultState();
    }
    $recovery = newRecoveryCode();
    $room = makeRoom($clean, $state, true);
    $room['recoveryHash'] = password_hash(normalizeRecoveryCode($recovery), PASSWORD_DEFAULT);
    touchUser($room['state'], $clientId, $room['users'][0]['name']);
    $token = makeToken($room, $room['users'][0]['name']);
    $snap = presentState($room['state']);
    if (file_put_contents(roomPath($room['id']), json_encode($room), LOCK_EX) === false) {
        flock($lock, LOCK_UN); fclose($lock);
        out(['error' => 'could not save the room on the host'], 500);
    }
    flock($lock, LOCK_UN); fclose($lock);
    rateClear('claim_room');
    out(['roomId' => $room['id'], 'name' => $room['users'][0]['name'], 'token' => $token, 'clientId' => $clientId, 'state' => $snap, 'recoveryCode' => $recovery]);
}
function accountLogin(array $body): void {
    global $STATE_FILE;
    rateGuard('login', 12, 600);
    $name = trim((string)($body['name'] ?? ''));
    $pass = (string)($body['passkey'] ?? '');
    $clientId = cleanText($body['clientId'] ?? '', 64) ?: bin2hex(random_bytes(8));
    $hit = $name !== '' ? findUserRoom($name) : null;
    if ($hit) {
        [$file, , $found] = $hit;
        if (!password_verify($pass, $found['hash'])) { rateFail('login', 600); out(['error' => 'wrong username or passkey'], 401); }
        [$room, $h] = loadRoomLocked($file);
        $canonical = '';
        foreach ($room['users'] as $u) if (strcasecmp($u['name'], $name) === 0) { $canonical = $u['name']; $hash = $u['hash']; break; }
        if ($canonical === '' || !password_verify($pass, $hash)) { flock($h, LOCK_UN); fclose($h); rateFail('login', 600); out(['error' => 'wrong username or passkey'], 401); }
        touchUser($room['state'], $clientId, $canonical);
        $token = makeToken($room, $canonical);
        $snap = presentState($room['state']);
        saveRoom($h, $room);
        rateClear('login');
        out(['roomId' => $room['id'], 'name' => $canonical, 'token' => $token, 'clientId' => $clientId, 'state' => $snap]);
    }
    // the classic single room still works: name + the shared room code (until claimed)
    if (defined('ROOM_CODE') && hash_equals((string)ROOM_CODE, $pass)) {
        if (findClaimedRoom()) out(['error' => 'this room now uses usernames and passkeys — log in again'], 403);
        [$state, $h] = loadStateLocked($STATE_FILE);
        touchUser($state, $clientId, $name);
        $snap = presentState($state);
        saveState($h, $state);
        rateClear('login');
        out(['legacy' => true, 'name' => $name, 'code' => $pass, 'clientId' => $clientId, 'state' => $snap]);
    }
    rateFail('login', 600);
    out(['error' => 'wrong username or passkey'], 401);
}
// Reset a forgotten passkey with the room's one-time recovery code and issue a
// fresh recovery code (the old one stops working).
function accountRecover(array $body): void {
    rateGuard('recover', 10, 600);
    $name = trim((string)($body['name'] ?? ''));
    $recovery = normalizeRecoveryCode((string)($body['recoveryCode'] ?? ''));
    $new = (string)($body['passkey'] ?? '');
    if (!validPasskey($new)) out(['error' => 'new passkey needs at least 8 characters'], 400);
    $clientId = cleanText($body['clientId'] ?? '', 64) ?: bin2hex(random_bytes(8));
    $hit = $name !== '' ? findUserRoom($name) : null;
    if (!$hit) { rateFail('recover', 600); out(['error' => 'wrong username or recovery code'], 401); }
    [$file] = $hit;
    [$room, $h] = loadRoomLocked($file);
    if ($recovery === '' || empty($room['recoveryHash']) || !password_verify($recovery, $room['recoveryHash'])) {
        flock($h, LOCK_UN); fclose($h);
        rateFail('recover', 600);
        out(['error' => 'wrong username or recovery code'], 401);
    }
    $idx = roomUserIndex($room, $name);
    if ($idx === null) { flock($h, LOCK_UN); fclose($h); rateFail('recover', 600); out(['error' => 'wrong username or recovery code'], 401); }
    $canonical = (string)$room['users'][$idx]['name'];
    $room['users'][$idx]['hash'] = password_hash($new, PASSWORD_DEFAULT);
    $room['users'][$idx]['tokenVersion'] = (int)($room['users'][$idx]['tokenVersion'] ?? 0) + 1;
    $fresh = newRecoveryCode();
    $room['recoveryHash'] = password_hash(normalizeRecoveryCode($fresh), PASSWORD_DEFAULT);
    touchUser($room['state'], $clientId, $canonical);
    $token = makeToken($room, $canonical);
    $snap = presentState($room['state']);
    saveRoom($h, $room);
    rateClear('recover');
    out(['roomId' => $room['id'], 'name' => $canonical, 'token' => $token, 'clientId' => $clientId, 'state' => $snap, 'recoveryCode' => $fresh]);
}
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

// ── request parsing ──
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$body = [];
if ($method === 'POST') {
    $raw = file_get_contents('php://input');
    $body = $raw ? (json_decode($raw, true) ?? []) : [];
} elseif ($method !== 'GET') {
    out(['error' => 'method not allowed'], 405);
}
$action = cleanText($body['action'] ?? '', 32);
$clientId = cleanText($body['clientId'] ?? '', 64);

// ── accounts: creating a room or logging in needs no existing room ──
if ($method === 'POST' && $action === 'create_room') accountCreate($body);
if ($method === 'POST' && $action === 'claim_room') accountClaim($body);
if ($method === 'POST' && $action === 'login') accountLogin($body);
if ($method === 'POST' && $action === 'recover') accountRecover($body);

// ── resolve the room: an account token first, then the classic shared room code ──
// New clients send X-Room-Token / X-Room-Code headers so secrets stay out of URLs.
$token = trim((string)($_SERVER['HTTP_X_ROOM_TOKEN'] ?? ''));
if ($token === '') $token = (string)($body['token'] ?? $_GET['token'] ?? '');
$code = trim((string)($_SERVER['HTTP_X_ROOM_CODE'] ?? ''));
if ($code === '') $code = $method === 'POST' ? (string)($body['code'] ?? '') : (string)($_GET['code'] ?? '');
$roomId = null; $authName = null;
if ($token !== '') {
    $v = verifyToken($token);
    if (!$v) out(['error' => 'session expired — log in again'], 403);
    [$roomId, $authName] = $v;
} else {
    if (!hash_equals((string)ROOM_CODE, $code)) out(['error' => 'wrong room code'], 403);
    if (findClaimedRoom()) out(['error' => 'this room now uses usernames and passkeys — log in again'], 403);
}

if ($roomId !== null) {
    [$room, $h] = loadRoomLocked(roomPath($roomId));
    $state = &$room['state'];
    $persist = function () use (&$room, $h) { saveRoom($h, $room); };
} else {
    [$state, $h] = loadStateLocked($STATE_FILE);
    $persist = function () use (&$state, $h) { saveState($h, $state); };
}
$name = $authName ?? cleanText($body['name'] ?? '', 30);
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

    case 'passkey_change': {
        if ($roomId === null) { $persist(); out(presentState($state) + ['error' => 'this room uses a shared room code — create or claim an account room to use passkeys'], 403); }
        $idx = roomUserIndex($room, (string)$authName);
        if ($idx === null) { $persist(); out(presentState($state) + ['error' => 'account not found'], 404); }
        $current = (string)($body['currentPasskey'] ?? '');
        $new = (string)($body['passkey'] ?? '');
        if ($current === '' || !password_verify($current, $room['users'][$idx]['hash'])) {
            $persist(); out(presentState($state) + ['error' => 'current passkey is wrong'], 403);
        }
        if (!validPasskey($new)) { $persist(); out(presentState($state) + ['error' => 'new passkey needs at least 8 characters'], 400); }
        $room['users'][$idx]['hash'] = password_hash($new, PASSWORD_DEFAULT);
        $room['users'][$idx]['tokenVersion'] = (int)($room['users'][$idx]['tokenVersion'] ?? 0) + 1;   // revoke old sessions
        $respExtra['passkeyChanged'] = true;
        $respExtra['token'] = makeToken($room, (string)$authName);
        break;
    }
    case 'sessions_revoke': {
        if ($roomId === null) { $persist(); out(presentState($state) + ['error' => 'this room uses a shared room code — create or claim an account room to use passkeys'], 403); }
        $idx = roomUserIndex($room, (string)$authName);
        if ($idx === null) { $persist(); out(presentState($state) + ['error' => 'account not found'], 404); }
        $room['users'][$idx]['tokenVersion'] = (int)($room['users'][$idx]['tokenVersion'] ?? 0) + 1;
        $respExtra['sessionsRevoked'] = true;
        $respExtra['token'] = makeToken($room, (string)$authName);
        break;
    }
    case 'passkey_reset': {
        if ($roomId === null) { $persist(); out(presentState($state) + ['error' => 'this room uses a shared room code — create or claim an account room to use passkeys'], 403); }
        $idx = roomUserIndex($room, (string)$authName);
        if ($idx === null) { $persist(); out(presentState($state) + ['error' => 'account not found'], 404); }
        $new = (string)($body['passkey'] ?? '');
        if (!validPasskey($new)) { $persist(); out(presentState($state) + ['error' => 'new passkey needs at least 8 characters'], 400); }
        $other = null;
        foreach (($room['users'] ?? []) as $i => $u) if ((int)$i !== $idx) { $other = (int)$i; break; }
        if ($other === null) { $persist(); out(presentState($state) + ['error' => 'partner account not found'], 404); }
        $room['users'][$other]['hash'] = password_hash($new, PASSWORD_DEFAULT);
        $room['users'][$other]['tokenVersion'] = (int)($room['users'][$other]['tokenVersion'] ?? 0) + 1;   // revoke partner's old sessions
        $respExtra['resetName'] = (string)$room['users'][$other]['name'];
        break;
    }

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
        if (!$track) { $persist(); out(presentState($state) + ['error' => 'bad track']); }
        // stale-action guard: auto-advance based on an old track must not skip the new one
        if (!empty($body['expectedKey']) && trackKey($state['track']) !== (string)$body['expectedKey']) {
            $persist();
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
        if (!$found) { $persist(); out(presentState($state) + ['error' => 'note not found']); }
        if (!$mine) { $persist(); out(presentState($state) + ['error' => 'only the author can ' . ($action === 'note_edit' ? 'edit' : 'delete') . ' this note'], 403); }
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
        $persist();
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
$persist();
out($snap + $respExtra);
