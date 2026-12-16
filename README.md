# PixelSlash

Ultra-optimized browser multiplayer 3D pixel-art parkour & slash FPS arena engineered for Render's 0.1 vCPU free tier.

## Features
- **Pure First-Person 3D Cursor POV**: Wield a stylized 3D pixel mouse cursor-blade in first person while fighting other players rendered as floating 3D neon cursors.
- **Momentum-Preserving Movement & Combos**:
  - **Dash** (`Shift` / `E`, 3 regenerating charges + kill refund)
  - **Slide** (`Ctrl` / `C`, low friction & slope boost)
  - **Dash → Slide** (`DASH-SLIDE!`), **Slide → Jump** (`SLIDE-HOP!`), **Quake Air-Strafe**
  - **Wallrun & Wall-Kick** along neon holographic billboards
  - **Slam-Bounce** (Jump or Slide right after landing a Meteor Slam to convert vertical impact into horizontal velocity)
- **Hybrid PixelSlash & 3D Flash Combat**:
  - **Left Click (`LMB`)**: 3-hit diagonal + X-cross 3D pixel slash combo (scales damage & reach with speed)
  - **Right Click (`RMB`)**: Tap for rapid Flash Wave, hold to charge a piercing Hyper Flash Wave
  - **Scroll Wheel UP** *(or `Q`)*: Rising Flash Uppercut (launches both you and enemies skyward)
  - **Scroll Wheel DOWN** *(or `F`)*: Mid-air **Meteor Flash Slam** AoE / grounded **360° Flash Nova**
- **Cyberpunk Night City Destructible Arena**: Rooftop playground with ramps, jump pads, wallrun billboards, sky-bridges, glass barriers, and chain-exploding Energy Cores that shatter into voxels and regenerate after 20s.
- **Render 0.1 vCPU Architecture**: Single Node.js service with binary WebSocket frames (`perMessageDeflate: false`), pre-allocated 20Hz snapshot buffers, zero JSON in the hot loop, HTTP `Range` streaming for `/audio/bgm.mp3`, and lightweight Holo-Bots when fewer than 4 humans are online.

## Controls (AZERTY & QWERTY Compatible)
| Action | Key / Input |
| :--- | :--- |
| Move | `Z Q S D` (AZERTY) / `W A S D` (QWERTY) — physical keycodes |
| Jump / Wall-Kick / Slide-Hop | `Space` |
| Dash (3 charges) | `Shift` or `E` |
| Slide | `Ctrl` or `C` |
| 3-Hit Slash Combo | `Left Click` |
| Flash Wave (tap / hold to charge) | `Right Click` |
| Uppercut / Meteor Slam & Nova | `Scroll Wheel ↑ / ↓` (or `Q` / `F`) |
| Mute Audio / Controls Help / Pause | `M` / `H` / `ESC` |

## Development & Scripts

```bash
npm install
npm run dev        # Runs Vite client dev server + tsx watch game server
npm run typecheck  # TypeScript strict check across shared, server, client & tests
npm test           # Full Vitest suite (physics, combat, arena, protocol, WS integration & 40-player benchmark)
npm run build      # Builds dist/client and bundles dist/server/index.js
npm start          # Starts production server on 0.0.0.0:$PORT (default 3000)
```

## Deploying on Render (Free Tier)
This repository includes a [`render.yaml`](./render.yaml) Blueprint:
- **Type**: Web Service (`Node`)
- **Build Command**: `npm ci && npm run build`
- **Start Command**: `npm start`
- **Health Check Path**: `/health`
- **Env**: `NODE_ENV=production`
