# PixelSlash

Ultra-optimized browser multiplayer 3D pixel-art parkour & slash FPS arena engineered for Render's 0.1 vCPU free tier.

## Features
- **Pure First-Person 3D Cursor POV**: Wield a stylized 3D pixel mouse cursor-blade in first person while fighting other players rendered as prominent glowing 3D neon cursors (auto-assigned unique neon colors per player, **3x Retro** pixel rendering by default).
- **3D Cyber-Forge Blacksmith Shop & 6 Distinct Cursor Kits (`1 kill = 1 point`)**: Open the full-screen 3D **Cyber-Forge Armory** (complete with a voxel Cyber-Blacksmith NPC hammering at a plasma furnace, holographic anvil, drag-to-rotate 3D turntable, arrow browsing, live stat bars, and forge SFX) to unlock and equip 6 cursors with unique combat kits and signature elemental attack VFX:
  - **Pixel Classic** *(Free)*: Balanced baseline — 3-hit LMB slash combo + charged RMB Flash Wave.
  - **Mecha Overlord** *(3 pts)*: Spawns with **+25 HP Shield (125 HP)** & **+10% RMB Flash Wave damage**, `-10% LMB damage`.
  - **Solar Inferno** *(5 pts)*: **+15% LMB melee damage** + passive **5 DPS Burning Aura** (`6.5m` radius).
  - **Prism Hyper-Laser** *(8 pts)*: **Hold RMB** fires a continuous **30m 40 DPS plasma laser beam**; LMB melee disabled.
  - **Thunder Volt** *(10 pts)*: **+10% movement speed**, **+1 Max Dash charge (4 base)**, and **35% Chain Lightning** arcs to up to 2 enemies within `9m`; `-10% direct hit damage`.
  - **Ronin Katana** *(15 pts)*: **+25% LMB damage** & **+25% slash reach**, no ranged Flash Wave — **BOTH LMB & RMB** execute stackable rapid dual-hand slashes.
- **Momentum-Preserving Movement & Combos**:
  - **Dash** (`Shift` / `E`, 3 regenerating charges up to 5 on killstreaks + kill refund)
  - **Slide** (`Ctrl` / `C`, low friction & slope boost)
  - **Dash → Slide** (`DASH-SLIDE!`), **Slide → Jump** (`SLIDE-HOP!`), **Quake Air-Strafe**
  - **Wallrun & Wall-Kick** along neon holographic billboards (ground & high-sky tiers)
  - **Slam-Bounce** (Jump or Slide right after landing a Meteor Slam to convert vertical impact into horizontal velocity)
  - **Geometry Dash Intangible Air Orbs**: Mid-air `Jump` (yellow), `Dash` (cyan), and `Sky Boost` (magenta) orbs with generous `5.4m` trigger reach let you chain aerial combos up to the sky platforms.
- **Hybrid PixelSlash & 3D Flash Combat**:
  - **Left Click (`LMB`)**: 3-hit diagonal + X-cross 3D pixel slash combo (scales damage & reach with speed; surgically carves blocks along the exact slash plane)
  - **Right Click (`RMB`)**: Tap for rapid Flash Wave, hold to charge a piercing Hyper Flash Wave (blasts narrow slits or deep tunnels straight through solid voxel walls & pillars)
  - **Scroll Wheel UP** *(or `Q`)*: Rising Flash Uppercut (launches both you and enemies skyward)
  - **Scroll Wheel DOWN** *(or `F`)*: Mid-air **Meteor Flash Slam** AoE / grounded **360° Flash Nova**
  - **WORLD SLASH (Map Drop)**: Grab the perturbed purple void orb in the center sky, hold **`RMB` for 5.0 seconds** with escalating laser power-up animation & audio, and unleash a colossal wall-piercing cleave across the entire arena with **anime B&W impact frames** that one-shots even shielded targets and obliterates every voxel structure in its corridor.
- **True Progressive Small-Cube Voxel Carving, Fissures, Killstreaks & 5s Killcam**:
  - Arena inner neon walls, tower columns, support pillars, perimeter guardrails, glass barriers, crates, **subdivided sky-bridges**, and explosive Energy Cores progressively fracture into **`2×2×2` (`0.7m`) small sub-cubes** right along the slash cut-plane, launch flying pixel debris in a staggered wave crumble on break, and regenerate after 20s; static walls, floors, and ramps take real **3D small-cube pixel fissures** carved along every slash.
  - **Killstreak Tiers** (`IGNITED`, `BLAZING`, `INFERNO`, `PLASMA OVERDRIVE`) grant stacking speed, damage, cooldown reduction, bonus dashes, kill-heal, and 3D flame/plasma trails.
  - **5-Second Killcam Replay** (with 0.5x slow-mo fatal hit) on PvP eliminations, and quick 1.8s respawn on void falls.
- **Cyberpunk Night City Destructible Arena**: Multi-tier rooftop playground with ramps, jump pads, **Shield (`+150 HP` up to `250`)** crystals, sky platforms, destructible sky-bridges, glass barriers, and chain-exploding Energy Cores.
- **Render 0.1 vCPU Architecture**: Single Node.js service (`enableBots: false` by default) with binary WebSocket frames (`perMessageDeflate: false`), pre-allocated 20Hz snapshot buffers, zero JSON in the hot loop, and HTTP `Range` streaming for `/audio/bgm.mp3`.

## Controls (AZERTY & QWERTY Compatible)
| Action | Key / Input |
| :--- | :--- |
| Move | `Z Q S D` (AZERTY) / `W A S D` (QWERTY) — physical keycodes |
| Jump / Wall-Kick / Slide-Hop / Air Orb | `Space` |
| Dash (3–5 charges) | `Shift` or `E` |
| Slide | `Ctrl` or `C` |
| 3-Hit Slash Combo | `Left Click` |
| Flash Wave / **World Slash** (5s hold with orb) | `Right Click` |
| Uppercut / Meteor Slam & Nova | `Scroll Wheel ↑ / ↓` (or `Q` / `F`) |
| Mute Audio / Controls Help / Pause & Armory | `M` / `H` / `ESC` |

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
