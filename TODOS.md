# TODOs

## Mobile Touch Controls
Add left/right touch zones for mobile steering. ~100 lines of touch input code. The Animoca Minds audience is largely mobile.

## Binary Wire Format
If JSON bandwidth (48 KB/sec per client at 20 players) becomes an issue on mobile networks, switch to binary ArrayBuffer encoding. Would cut bandwidth ~60%.

## Multi-Room Support
Current server handles one room of 20 players max. If concurrent users exceed 20, need room routing — either spawn additional Fly.io machines or add a room manager to server.js.

## Reconnection Handling
If a player disconnects briefly (wifi switch, tab sleep), they lose their snake. Add a 10-second grace period: keep snake alive, allow rejoin with same session token stored in URL hash.
