Original prompt: when I respawn I can't see other players

- Investigating respawn-related multiplayer visibility bug in `neon-slither-multiplayer`.
- Initial read points to client visibility/interpolation state around `onSnapshot`, `onDeath`, and `onSpawn` in `public/index.html`.
- Need local repro with at least two clients before patching.
- Patched `onSnapshot()` so any snake present in the authoritative snapshot is forced visible again. This closes the stale hidden-renderer path where snakes could remain invisible in-world while still appearing on the minimap.
- Existing Node tests do not cover this browser-only regression; manual multiplayer repro is still the ideal final verification.
- Added mobile-focused frontend support in `public/index.html`: coarse-pointer responsive HUD, safe-area-aware layout, a touch steer pad, and a hold-to-boost button wired into the existing input system.
- Desktop keyboard controls remain intact. Existing Node tests still pass, but touch behavior still needs a real browser/device check.
- Adjusted orb growth so a single eaten orb adds exactly one segment target instead of two. Added a regression test for the snake update/eat path.

- Patched client snapshot handling so authoritative alive snapshots re-show hidden renderers, preventing remote snakes from staying invisible after respawn.
- Verification: `npm test` passes. Browser verification was attempted against a local server on port 3001, but the Playwright browser binary was unavailable without adding extra project dependencies.

- Hid the touch-mode watermark text instead of replacing it with "Drag to steer • Hold boost".
- Global keyboard input now ignores keydown capture while typing into editable fields, so W/A/S/D can be entered into the name input without being swallowed by game controls.
