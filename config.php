<?php
// ── Murphy shared-room config ──────────────────────────────────────
// 1) Change ROOM_CODE to a long private passphrase (both phones/computers
//    enter this same code once to join the room).
// 2) Keep this file on the server. It is blocked from web access by .htaccess,
//    and visiting it directly only defines constants (prints nothing).
define('ROOM_CODE', 'CHANGE_ME_to_a_long_private_passphrase');
