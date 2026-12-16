import { AttackKind, CURSOR_COLORS, MAX_NAME_LENGTH, RESPAWN_TIME_S } from '../../../shared/constants.js';
import type { ConnectionStatus } from '../engine/netClient.js';
import type { GameSettings, HudState } from '../types.js';

const COLOR_NAMES: readonly string[] = [
  'Cyber Cyan',
  'Hot Magenta',
  'Neon Violet',
  'Acid Lime',
  'Solar Gold',
  'Laser Coral',
  'Electric Blue',
  'Pure Pixel White',
];

const CHARGE_CIRCUMFERENCE = 2 * Math.PI * 26;

export interface HudCallbacks {
  onPlay: (name: string) => void;
  onResume: () => void;
  onReturnToMenu: () => void;
  onSettingsChange: (partial: Partial<GameSettings>) => void;
  onNameChange: (name: string) => void;
  onToggleMute: () => void;
}

function hexToCss(hex: number): string {
  return `#${(hex & 0xffffff).toString(16).padStart(6, '0')}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function attackVerb(kind: number): string {
  switch (kind) {
    case AttackKind.Slash1:
    case AttackKind.Slash2:
      return 'SLASHED';
    case AttackKind.Slash3:
      return 'CLEAVED';
    case AttackKind.FlashWave:
      return 'FLASHED';
    case AttackKind.Uppercut:
      return 'UPPERCUT';
    case AttackKind.FlashSlam:
      return 'METEORED';
    case AttackKind.FlashNova:
      return 'NOVA-BLASTED';
    case 200:
      return 'CORE-BLASTED';
    case 255:
      return 'FELL INTO VOID';
    default:
      return 'ELIMINATED';
  }
}

export class HudController {
  private readonly root: HTMLElement;
  private readonly callbacks: HudCallbacks;
  private settings: GameSettings;

  // Major containers
  private readonly menuOverlay: HTMLElement;
  private readonly hudLayer: HTMLElement;
  private readonly deathOverlay: HTMLElement;
  private readonly settingsOverlay: HTMLElement;
  private readonly helpCard: HTMLElement;

  // Menu elements
  private readonly nameInput: HTMLInputElement;
  private readonly menuConnPill: HTMLElement;
  private readonly menuConnText: HTMLElement;
  private readonly menuMuteBtn: HTMLButtonElement;
  private readonly menuSwatches: HTMLButtonElement[] = [];

  // Active HUD elements
  private readonly crosshairEl: HTMLElement;
  private readonly chargeRingEl: SVGSVGElement;
  private readonly chargeFgEl: SVGCircleElement;
  private readonly hitmarkerEl: HTMLElement;

  private readonly stateBadgesEl: HTMLElement;
  private readonly speedRowEl: HTMLElement;
  private readonly speedValEl: HTMLElement;
  private readonly hpBoxEl: HTMLElement;
  private readonly hpValEl: HTMLElement;
  private readonly hpFillEl: HTMLElement;
  private readonly dashPips: HTMLElement[] = [];
  private readonly dashRechargeFillEl: HTMLElement;

  private readonly wheelUpTileEl: HTMLElement;
  private readonly wheelUpMaskEl: HTMLElement;
  private readonly wheelDownTileEl: HTMLElement;
  private readonly wheelDownMaskEl: HTMLElement;
  private readonly flowValEl: HTMLElement;
  private readonly flowFillEl: HTMLElement;

  private readonly styleBoxEl: HTMLElement;
  private readonly styleRankEl: HTMLElement;
  private readonly styleScoreEl: HTMLElement;
  private readonly trickPopupEl: HTMLElement;

  private readonly netBadgeEl: HTMLElement;
  private readonly pingValEl: HTMLElement;
  private readonly fpsValEl: HTMLElement;
  private readonly onlineValEl: HTMLElement;
  private readonly lbListEl: HTMLElement;
  private readonly killfeedEl: HTMLElement;

  // Death overlay elements
  private readonly deathKillerEl: HTMLElement;
  private readonly respawnFillEl: HTMLElement;
  private readonly respawnTextEl: HTMLElement;

  // Settings drawer elements
  private readonly sensRange: HTMLInputElement;
  private readonly sensValEl: HTMLElement;
  private readonly fovRange: HTMLInputElement;
  private readonly fovValEl: HTMLElement;
  private readonly musicRange: HTMLInputElement;
  private readonly musicValEl: HTMLElement;
  private readonly sfxRange: HTMLInputElement;
  private readonly sfxValEl: HTMLElement;
  private readonly settingsMuteBtn: HTMLButtonElement;
  private readonly pixelBtns: HTMLButtonElement[] = [];
  private readonly settingsSwatches: HTMLButtonElement[] = [];

  // Diff caches to avoid DOM thrashing
  private lastLbKey = '';
  private lastKfKey = '';
  private lastTrickTimestamp = -1;
  private lastStyleRank = '';
  private lastStateBadgesKey = '';
  private slashAnimTimeout: number | null = null;
  private stylePopTimeout: number | null = null;
  private settingsOpen = false;
  private helpVisible = false;

  constructor(
    root: HTMLElement,
    initialSettings: GameSettings,
    initialName: string,
    callbacks: HudCallbacks
  ) {
    this.root = root;
    this.settings = { ...initialSettings };
    this.callbacks = callbacks;

    this.root.innerHTML = this.buildMarkup(initialName);
    this.applyAccentColor(this.settings.cursorColorIndex);

    // Query containers
    this.menuOverlay = this.q('#ps-menu-overlay');
    this.hudLayer = this.q('#ps-hud');
    this.deathOverlay = this.q('#ps-death-overlay');
    this.settingsOverlay = this.q('#ps-settings-overlay');
    this.helpCard = this.q('#ps-help-card');

    // Menu elements
    this.nameInput = this.q<HTMLInputElement>('#ps-name-input');
    this.menuConnPill = this.q('#ps-menu-conn');
    this.menuConnText = this.q('#ps-menu-conn-text');
    this.menuMuteBtn = this.q<HTMLButtonElement>('#ps-menu-mute');

    // Active HUD elements
    this.crosshairEl = this.q('#ps-crosshair');
    this.chargeRingEl = this.q<SVGSVGElement>('#ps-charge-ring');
    this.chargeFgEl = this.q<SVGCircleElement>('#ps-charge-fg');
    this.hitmarkerEl = this.q('#ps-hitmarker');

    this.stateBadgesEl = this.q('#ps-state-badges');
    this.speedRowEl = this.q('#ps-speed-row');
    this.speedValEl = this.q('#ps-speed-val');
    this.hpBoxEl = this.q('#ps-hp-box');
    this.hpValEl = this.q('#ps-hp-val');
    this.hpFillEl = this.q('#ps-hp-fill');
    this.dashRechargeFillEl = this.q('#ps-dash-recharge-fill');

    for (let i = 0; i < 3; i++) {
      this.dashPips.push(this.q(`#ps-dash-pip-${i}`));
    }

    this.wheelUpTileEl = this.q('#ps-ab-up');
    this.wheelUpMaskEl = this.q('#ps-ab-up-mask');
    this.wheelDownTileEl = this.q('#ps-ab-down');
    this.wheelDownMaskEl = this.q('#ps-ab-down-mask');
    this.flowValEl = this.q('#ps-flow-val');
    this.flowFillEl = this.q('#ps-flow-fill');

    this.styleBoxEl = this.q('#ps-style-box');
    this.styleRankEl = this.q('#ps-style-rank');
    this.styleScoreEl = this.q('#ps-style-score');
    this.trickPopupEl = this.q('#ps-trick-popup');

    this.netBadgeEl = this.q('#ps-net-badge');
    this.pingValEl = this.q('#ps-ping-val');
    this.fpsValEl = this.q('#ps-fps-val');
    this.onlineValEl = this.q('#ps-online-val');
    this.lbListEl = this.q('#ps-lb-list');
    this.killfeedEl = this.q('#ps-killfeed');

    // Death overlay
    this.deathKillerEl = this.q('#ps-death-killer');
    this.respawnFillEl = this.q('#ps-respawn-fill');
    this.respawnTextEl = this.q('#ps-respawn-text');

    // Settings drawer
    this.sensRange = this.q<HTMLInputElement>('#ps-set-sens');
    this.sensValEl = this.q('#ps-set-sens-val');
    this.fovRange = this.q<HTMLInputElement>('#ps-set-fov');
    this.fovValEl = this.q('#ps-set-fov-val');
    this.musicRange = this.q<HTMLInputElement>('#ps-set-music');
    this.musicValEl = this.q('#ps-set-music-val');
    this.sfxRange = this.q<HTMLInputElement>('#ps-set-sfx');
    this.sfxValEl = this.q('#ps-set-sfx-val');
    this.settingsMuteBtn = this.q<HTMLButtonElement>('#ps-set-mute');

    this.mountSwatches(this.q('#ps-menu-swatches'), this.menuSwatches);
    this.mountSwatches(this.q('#ps-set-swatches'), this.settingsSwatches);

    this.root.querySelectorAll<HTMLButtonElement>('[data-pixel-scale]').forEach((btn) => {
      this.pixelBtns.push(btn);
      btn.addEventListener('click', () => {
        const scale = Number(btn.dataset.pixelScale) as 1 | 2 | 3;
        this.callbacks.onSettingsChange({ pixelScale: scale });
      });
    });

    this.bindEvents();
    this.syncSettings(this.settings);
  }

  public showMenu(): void {
    this.menuOverlay.classList.remove('ps-hidden');
    this.hudLayer.classList.add('ps-hidden');
    this.deathOverlay.classList.add('ps-hidden');
    this.hideSettings();
  }

  public enterGame(): void {
    this.menuOverlay.classList.add('ps-hidden');
    this.hudLayer.classList.remove('ps-hidden');
    this.hideSettings();
  }

  public showSettings(): void {
    this.settingsOpen = true;
    this.settingsOverlay.classList.remove('ps-hidden');
  }

  public hideSettings(): void {
    this.settingsOpen = false;
    this.settingsOverlay.classList.add('ps-hidden');
  }

  public isSettingsOpen(): boolean {
    return this.settingsOpen;
  }

  public toggleHelp(): void {
    this.helpVisible = !this.helpVisible;
    this.helpCard.classList.toggle('ps-hidden', !this.helpVisible);
  }

  public syncSettings(settings: GameSettings): void {
    this.settings = { ...settings };
    this.applyAccentColor(settings.cursorColorIndex);

    this.sensRange.value = String(settings.sensitivity);
    this.sensValEl.textContent = `${settings.sensitivity.toFixed(2)}x`;

    this.fovRange.value = String(settings.fov);
    this.fovValEl.textContent = `${Math.round(settings.fov)}°`;

    this.musicRange.value = String(Math.round(settings.musicVolume * 100));
    this.musicValEl.textContent = `${Math.round(settings.musicVolume * 100)}%`;

    this.sfxRange.value = String(Math.round(settings.sfxVolume * 100));
    this.sfxValEl.textContent = `${Math.round(settings.sfxVolume * 100)}%`;

    const muteLabel = settings.muted ? 'AUDIO: OFF [M]' : 'AUDIO: ON [M]';
    this.menuMuteBtn.textContent = settings.muted ? 'SFX OFF' : 'SFX ON';
    this.menuMuteBtn.classList.toggle('is-muted', settings.muted);
    this.settingsMuteBtn.textContent = muteLabel;
    this.settingsMuteBtn.classList.toggle('is-muted', settings.muted);

    for (const btn of this.pixelBtns) {
      btn.classList.toggle('is-active', Number(btn.dataset.pixelScale) === settings.pixelScale);
    }

    this.menuSwatches.forEach((el, idx) => {
      el.classList.toggle('is-active', idx === settings.cursorColorIndex);
    });
    this.settingsSwatches.forEach((el, idx) => {
      el.classList.toggle('is-active', idx === settings.cursorColorIndex);
    });
  }

  public setConnectionStatus(status: ConnectionStatus, playerCount: number): void {
    this.menuConnPill.classList.remove('is-online', 'is-solo');
    this.netBadgeEl.classList.remove('is-solo');

    if (status === 'connected') {
      this.menuConnPill.classList.add('is-online');
      this.menuConnText.textContent = `ONLINE // ${playerCount} IN ARENA`;
      this.netBadgeEl.textContent = 'LIVE';
    } else if (status === 'connecting') {
      this.menuConnText.textContent = 'CONNECTING TO ARENA...';
      this.netBadgeEl.classList.add('is-solo');
      this.netBadgeEl.textContent = 'SYNC...';
    } else {
      this.menuConnPill.classList.add('is-solo');
      this.menuConnText.textContent = 'SOLO SANDBOX // AUTO-RECONNECTING';
      this.netBadgeEl.classList.add('is-solo');
      this.netBadgeEl.textContent = 'SOLO';
    }
  }

  public setDeathInfo(killerName: string, killerColorHex: number, attackKind: number): void {
    const color = hexToCss(killerColorHex);
    const verb = killerName === 'THE VOID' ? 'CONSUMED BY' : `${attackVerb(attackKind)} BY`;
    this.deathKillerEl.innerHTML = `${verb} <span style="color:${color}">${escapeHtml(killerName)}</span>`;
  }

  public triggerCrosshairSlash(kind: number): void {
    this.crosshairEl.classList.remove('is-slash-0', 'is-slash-1', 'is-slash-2', 'is-heavy');
    // Force reflow for crisp re-trigger
    void this.crosshairEl.offsetWidth;

    if (kind === AttackKind.Slash1) {
      this.crosshairEl.classList.add('is-slash-0');
    } else if (kind === AttackKind.Slash2) {
      this.crosshairEl.classList.add('is-slash-1');
    } else if (kind === AttackKind.Slash3) {
      this.crosshairEl.classList.add('is-slash-2');
    } else {
      this.crosshairEl.classList.add('is-heavy');
    }

    if (this.slashAnimTimeout !== null) {
      window.clearTimeout(this.slashAnimTimeout);
    }
    this.slashAnimTimeout = window.setTimeout(() => {
      this.crosshairEl.classList.remove('is-slash-0', 'is-slash-1', 'is-slash-2', 'is-heavy');
      this.slashAnimTimeout = null;
    }, 130);
  }

  public update(state: HudState, nowMs: number): void {
    // 1. Crosshair RMB Charge Ring
    const charging = state.rmbCharge > 0.01;
    this.chargeRingEl.classList.toggle('is-charging', charging);
    this.chargeRingEl.classList.toggle('is-max', state.rmbCharge >= 0.96);
    if (charging) {
      const offset = CHARGE_CIRCUMFERENCE * (1 - Math.min(1, state.rmbCharge));
      this.chargeFgEl.style.strokeDashoffset = offset.toFixed(2);
    }

    // 2. Hitmarker
    const showHm = state.hitmarkerTimer > 0;
    this.hitmarkerEl.classList.toggle('is-active', showHm && !state.hitmarkerKill);
    this.hitmarkerEl.classList.toggle('is-kill', showHm && state.hitmarkerKill);

    // 3. Speedometer & Movement state pills
    this.speedValEl.textContent = state.speed.toFixed(1).padStart(4, '0');
    this.speedRowEl.classList.toggle('is-overdrive', state.speed >= 25);

    const badgeKey = `${state.wallrunSide}|${state.sliding ? 1 : 0}`;
    if (badgeKey !== this.lastStateBadgesKey) {
      this.lastStateBadgesKey = badgeKey;
      let html = '';
      if (state.wallrunSide === -1) {
        html += `<span class="ps-state-pill">WALLRUN L</span>`;
      } else if (state.wallrunSide === 1) {
        html += `<span class="ps-state-pill">WALLRUN R</span>`;
      }
      if (state.sliding) {
        html += `<span class="ps-state-pill is-slide">SLIDE</span>`;
      }
      this.stateBadgesEl.innerHTML = html;
    }

    // 4. HP & Dash pips
    const hpClamped = Math.max(0, Math.min(state.maxHp, Math.round(state.hp)));
    const hpPct = state.maxHp > 0 ? (hpClamped / state.maxHp) * 100 : 0;
    this.hpValEl.textContent = `${hpClamped}/${state.maxHp}`;
    this.hpFillEl.style.width = `${hpPct.toFixed(1)}%`;
    this.hpBoxEl.classList.toggle('is-low-hp', hpClamped > 0 && hpClamped <= 30);

    for (let i = 0; i < this.dashPips.length; i++) {
      this.dashPips[i].classList.toggle('is-ready', i < state.dashes);
    }
    this.dashRechargeFillEl.style.width = `${Math.round(state.dashRechargePct * 100)}%`;

    // 5. Abilities & Flow
    const upCd = Math.max(0, Math.min(1, state.wheelUpCdPct));
    this.wheelUpMaskEl.style.height = `${Math.round(upCd * 100)}%`;
    this.wheelUpTileEl.classList.toggle('is-ready', upCd <= 0.001);
    this.wheelUpTileEl.classList.toggle('is-cooling', upCd > 0.001);

    const downCd = Math.max(0, Math.min(1, state.wheelDownCdPct));
    this.wheelDownMaskEl.style.height = `${Math.round(downCd * 100)}%`;
    this.wheelDownTileEl.classList.toggle('is-ready', downCd <= 0.001);
    this.wheelDownTileEl.classList.toggle('is-cooling', downCd > 0.001);

    const flowInt = Math.round(Math.max(0, Math.min(100, state.flow)));
    this.flowValEl.textContent = `${flowInt}%`;
    this.flowFillEl.style.width = `${flowInt}%`;

    // 6. Style Rank & Trick Popup
    if (state.styleRank !== this.lastStyleRank) {
      this.lastStyleRank = state.styleRank;
      this.styleRankEl.textContent = state.styleRank;
      this.styleRankEl.style.color = state.styleColor;
      this.styleBoxEl.style.borderRightColor = state.styleColor;
      this.popStyleBox();
    }
    this.styleScoreEl.textContent = `${Math.round(state.styleScore)} PTS`;

    if (state.trickPopup && nowMs - state.trickPopup.timestamp < 1450) {
      if (state.trickPopup.timestamp !== this.lastTrickTimestamp) {
        this.lastTrickTimestamp = state.trickPopup.timestamp;
        this.trickPopupEl.textContent = `${state.trickPopup.label} +${state.trickPopup.points}`;
        this.trickPopupEl.style.color = state.trickPopup.color;
        this.trickPopupEl.classList.remove('is-visible');
        void this.trickPopupEl.offsetWidth;
        this.trickPopupEl.classList.add('is-visible');
        this.popStyleBox();
      }
    } else {
      this.trickPopupEl.classList.remove('is-visible');
    }

    // 7. Top-Right Telemetry
    this.pingValEl.textContent = `${state.pingMs}ms`;
    this.fpsValEl.textContent = `${state.fps} FPS`;
    this.onlineValEl.textContent = `${state.playerCount} ON`;

    // 8. Leaderboard (rebuild only on change)
    let lbKey = '';
    for (let i = 0; i < state.leaderboard.length; i++) {
      const e = state.leaderboard[i];
      lbKey += `${e.id}:${e.name}:${e.kills}:${e.streak}:${e.colorHex}:${e.isSelf ? 1 : 0}|`;
    }
    if (lbKey !== this.lastLbKey) {
      this.lastLbKey = lbKey;
      this.lbListEl.innerHTML = state.leaderboard
        .map((entry, idx) => {
          const color = hexToCss(entry.colorHex);
          const botTag = entry.isBot ? `<span class="ps-lb-bot">BOT</span>` : '';
          const streakStr = entry.streak >= 3 ? ` 🔥${entry.streak}` : '';
          return `<div class="ps-lb-row${entry.isSelf ? ' is-self' : ''}">
            <span class="ps-lb-rank">#${idx + 1}</span>
            <span class="ps-lb-dot" style="background:${color};box-shadow:0 0 6px ${color}"></span>
            <span class="ps-lb-name">${escapeHtml(entry.name)}${botTag}</span>
            <span class="ps-lb-score">${entry.kills}${streakStr}</span>
          </div>`;
        })
        .join('');
    }

    // 9. Killfeed (max 4 entries)
    let kfKey = '';
    for (let i = 0; i < state.killfeed.length; i++) {
      kfKey += `${state.killfeed[i].id}|`;
    }
    if (kfKey !== this.lastKfKey) {
      this.lastKfKey = kfKey;
      this.killfeedEl.innerHTML = state.killfeed
        .map((k) => {
          const kc = hexToCss(k.killerColor);
          const vc = hexToCss(k.victimColor);
          return `<div class="ps-kf-item">
            <span style="color:${kc}">${escapeHtml(k.killerName)}</span>
            <span class="ps-kf-verb">${attackVerb(k.attackKind)}</span>
            <span style="color:${vc}">${escapeHtml(k.victimName)}</span>
          </div>`;
        })
        .join('');
    }

    // 10. Death Overlay
    if (state.dead) {
      this.deathOverlay.classList.remove('ps-hidden');
      const pct = Math.max(0, Math.min(100, (state.respawnTimer / RESPAWN_TIME_S) * 100));
      this.respawnFillEl.style.width = `${pct.toFixed(1)}%`;
      this.respawnTextEl.textContent =
        state.respawnTimer > 0.05
          ? `RESPAWNING IN ${state.respawnTimer.toFixed(1)}s`
          : 'CLICK OR PRESS SPACE TO REDEPLOY';
    } else {
      this.deathOverlay.classList.add('ps-hidden');
    }
  }

  public dispose(): void {
    if (this.slashAnimTimeout !== null) window.clearTimeout(this.slashAnimTimeout);
    if (this.stylePopTimeout !== null) window.clearTimeout(this.stylePopTimeout);
    this.root.innerHTML = '';
  }

  private popStyleBox(): void {
    this.styleBoxEl.classList.add('is-pop');
    if (this.stylePopTimeout !== null) {
      window.clearTimeout(this.stylePopTimeout);
    }
    this.stylePopTimeout = window.setTimeout(() => {
      this.styleBoxEl.classList.remove('is-pop');
      this.stylePopTimeout = null;
    }, 120);
  }

  private applyAccentColor(colorIndex: number): void {
    const hex = CURSOR_COLORS[colorIndex] ?? CURSOR_COLORS[0];
    document.documentElement.style.setProperty('--ps-accent', hexToCss(hex));
  }

  private mountSwatches(container: HTMLElement, out: HTMLButtonElement[]): void {
    CURSOR_COLORS.forEach((hex, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ps-swatch';
      const css = hexToCss(hex);
      btn.style.background = css;
      btn.style.color = css;
      btn.title = COLOR_NAMES[idx] ?? `Color ${idx + 1}`;
      btn.addEventListener('click', () => {
        this.callbacks.onSettingsChange({ cursorColorIndex: idx });
      });
      container.appendChild(btn);
      out.push(btn);
    });
  }

  private bindEvents(): void {
    const playBtn = this.q<HTMLButtonElement>('#ps-play-btn');
    playBtn.addEventListener('click', () => {
      this.callbacks.onPlay(this.getSanitizedName());
    });

    this.nameInput.addEventListener('input', () => {
      this.callbacks.onNameChange(this.getSanitizedName());
    });

    this.nameInput.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        this.callbacks.onPlay(this.getSanitizedName());
      }
    });

    this.menuMuteBtn.addEventListener('click', () => this.callbacks.onToggleMute());
    this.settingsMuteBtn.addEventListener('click', () => this.callbacks.onToggleMute());

    this.q('#ps-resume-btn').addEventListener('click', () => this.callbacks.onResume());
    this.q('#ps-mainmenu-btn').addEventListener('click', () => this.callbacks.onReturnToMenu());

    this.sensRange.addEventListener('input', () => {
      this.callbacks.onSettingsChange({ sensitivity: parseFloat(this.sensRange.value) });
    });

    this.fovRange.addEventListener('input', () => {
      this.callbacks.onSettingsChange({ fov: parseFloat(this.fovRange.value) });
    });

    this.musicRange.addEventListener('input', () => {
      this.callbacks.onSettingsChange({ musicVolume: parseFloat(this.musicRange.value) / 100 });
    });

    this.sfxRange.addEventListener('input', () => {
      this.callbacks.onSettingsChange({ sfxVolume: parseFloat(this.sfxRange.value) / 100 });
    });
  }

  private getSanitizedName(): string {
    const raw = this.nameInput.value.trim().slice(0, MAX_NAME_LENGTH);
    return raw || 'PIXEL';
  }

  private q<T extends Element = HTMLElement>(selector: string): T {
    const el = this.root.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Missing HUD element: ${selector}`);
    }
    return el;
  }

  private buildMarkup(initialName: string): string {
    return `
      <div class="ps-scanlines"></div>

      <!-- DROP-IN MENU -->
      <div id="ps-menu-overlay" class="ps-menu-overlay">
        <div class="ps-menu-card">
          <div class="ps-menu-header">
            <div>
              <h1 class="ps-title">PIXELSLASH</h1>
              <p class="ps-subtitle">CYBER-PARKOUR ARENA // 120HZ MOVEMENT</p>
            </div>
            <button id="ps-menu-mute" type="button" class="ps-icon-btn">SFX ON</button>
          </div>

          <div id="ps-menu-conn" class="ps-conn-pill">
            <span class="ps-conn-dot"></span>
            <span id="ps-menu-conn-text">CONNECTING TO ARENA...</span>
          </div>

          <div class="ps-field-row">
            <div>
              <label class="ps-label" for="ps-name-input">CALLSIGN</label>
              <input
                id="ps-name-input"
                class="ps-input"
                type="text"
                maxlength="${MAX_NAME_LENGTH}"
                value="${escapeHtml(initialName)}"
                placeholder="RUNNER"
                autocomplete="off"
                spellcheck="false"
              />
            </div>
            <div>
              <span class="ps-label">CURSOR COLOR</span>
              <div id="ps-menu-swatches" class="ps-swatches"></div>
            </div>
          </div>

          <div class="ps-controls-grid">
            <div class="ps-ctrl-item"><span>Move (AZERTY/QWERTY)</span><span class="ps-kbd">ZQSD / WASD</span></div>
            <div class="ps-ctrl-item"><span>3-Hit Slash</span><span class="ps-kbd">LMB</span></div>
            <div class="ps-ctrl-item"><span>Jump / Wall-Kick</span><span class="ps-kbd">SPACE</span></div>
            <div class="ps-ctrl-item"><span>Flash Wave (Charge)</span><span class="ps-kbd">RMB</span></div>
            <div class="ps-ctrl-item"><span>Dash (x3)</span><span class="ps-kbd">SHIFT / E</span></div>
            <div class="ps-ctrl-item"><span>Uppercut Launch</span><span class="ps-kbd">MOLETTE ↑ / Q</span></div>
            <div class="ps-ctrl-item"><span>Slide / Dash-Slide</span><span class="ps-kbd">CTRL / C</span></div>
            <div class="ps-ctrl-item"><span>Meteor Slam / Nova</span><span class="ps-kbd">MOLETTE ↓ / F</span></div>
          </div>

          <button id="ps-play-btn" type="button" class="ps-play-btn">DROP IN [CLICK]</button>
        </div>
      </div>

      <!-- ACTIVE HUD -->
      <div id="ps-hud" class="ps-hud ps-hidden">
        <div class="ps-top-left">
          <div class="ps-hint-strip">
            <span><strong>[H]</strong> CONTROLS</span>
            <span><strong>[M]</strong> AUDIO</span>
            <span><strong>[ESC]</strong> SETTINGS</span>
          </div>
          <div id="ps-help-card" class="ps-help-card ps-hidden">
            <div class="ps-help-title">COMBAT &amp; PARKOUR TECH</div>
            <div class="ps-ctrl-item"><span>Move</span><span class="ps-kbd">ZQSD / WASD</span></div>
            <div class="ps-ctrl-item"><span>Dash -> Slide Boost</span><span class="ps-kbd">SHIFT -> CTRL</span></div>
            <div class="ps-ctrl-item"><span>Slide-Hop / Wall-Kick</span><span class="ps-kbd">SPACE</span></div>
            <div class="ps-ctrl-item"><span>3-Hit Combo</span><span class="ps-kbd">LMB</span></div>
            <div class="ps-ctrl-item"><span>Charge Flash Wave</span><span class="ps-kbd">HOLD RMB</span></div>
            <div class="ps-ctrl-item"><span>Uppercut</span><span class="ps-kbd">WHEEL ↑ / Q</span></div>
            <div class="ps-ctrl-item"><span>Air Slam / Ground Nova</span><span class="ps-kbd">WHEEL ↓ / F</span></div>
          </div>
        </div>

        <!-- Center Dynamic Crosshair -->
        <div class="ps-crosshair-wrap">
          <svg id="ps-charge-ring" class="ps-charge-ring" viewBox="0 0 72 72">
            <circle class="ps-charge-bg" cx="36" cy="36" r="26"></circle>
            <circle id="ps-charge-fg" class="ps-charge-fg" cx="36" cy="36" r="26"></circle>
          </svg>
          <div id="ps-crosshair" class="ps-crosshair">
            <span class="ps-ch-dot"></span>
            <span class="ps-ch-tick ps-ch-top"></span>
            <span class="ps-ch-tick ps-ch-bottom"></span>
            <span class="ps-ch-tick ps-ch-left"></span>
            <span class="ps-ch-tick ps-ch-right"></span>
          </div>
          <div id="ps-hitmarker" class="ps-hitmarker">
            <span class="ps-hm-line ps-hm-1"></span>
            <span class="ps-hm-line ps-hm-2"></span>
            <span class="ps-hm-line ps-hm-3"></span>
            <span class="ps-hm-line ps-hm-4"></span>
          </div>
        </div>

        <!-- Bottom-Left Vitals & Speed -->
        <div class="ps-bottom-left">
          <div id="ps-state-badges" class="ps-state-badges"></div>
          <div id="ps-speed-row" class="ps-speed-row">
            <span id="ps-speed-val" class="ps-speed-val">00.0</span>
            <span class="ps-speed-unit">M/S</span>
            <span class="ps-speed-tag">OVERDRIVE</span>
          </div>
          <div id="ps-hp-box" class="ps-panel-box">
            <div class="ps-hp-header">
              <span>INTEGRITY</span>
              <span id="ps-hp-val">100/100</span>
            </div>
            <div class="ps-hp-track">
              <div id="ps-hp-fill" class="ps-hp-fill"></div>
            </div>
            <div class="ps-dash-row">
              <div class="ps-dash-pips">
                <div id="ps-dash-pip-0" class="ps-dash-pip is-ready"></div>
                <div id="ps-dash-pip-1" class="ps-dash-pip is-ready"></div>
                <div id="ps-dash-pip-2" class="ps-dash-pip is-ready"></div>
              </div>
              <div class="ps-dash-recharge-track">
                <div id="ps-dash-recharge-fill" class="ps-dash-recharge-fill"></div>
              </div>
            </div>
          </div>
        </div>

        <!-- Bottom-Center Flow & Wheel Cooldowns -->
        <div class="ps-bottom-center">
          <div class="ps-ability-row">
            <div id="ps-ab-up" class="ps-ability-tile is-ready">
              <div id="ps-ab-up-mask" class="ps-ability-cd-mask"></div>
              <span class="ps-ability-key">↑ WHEEL / [Q]</span>
              <span class="ps-ability-name">UPPERCUT</span>
            </div>
            <div id="ps-ab-down" class="ps-ability-tile is-ready">
              <div id="ps-ab-down-mask" class="ps-ability-cd-mask"></div>
              <span class="ps-ability-key">↓ WHEEL / [F]</span>
              <span class="ps-ability-name">SLAM / NOVA</span>
            </div>
          </div>
          <div class="ps-flow-wrap">
            <div class="ps-flow-label-row">
              <span>FLOW OVERDRIVE</span>
              <span id="ps-flow-val">0%</span>
            </div>
            <div class="ps-flow-track">
              <div id="ps-flow-fill" class="ps-flow-fill"></div>
            </div>
          </div>
        </div>

        <!-- Center-Right Style Rank & Trick Popup -->
        <div class="ps-style-cluster">
          <div id="ps-style-box" class="ps-style-rank-box">
            <div id="ps-style-rank" class="ps-style-rank">D</div>
            <div id="ps-style-score" class="ps-style-score">0 PTS</div>
          </div>
          <div id="ps-trick-popup" class="ps-trick-popup"></div>
        </div>

        <!-- Top-Right Telemetry, Leaderboard & Killfeed -->
        <div class="ps-top-right">
          <div class="ps-net-bar">
            <span id="ps-net-badge" class="ps-net-badge is-solo">SYNC...</span>
            <span id="ps-ping-val">0ms</span>
            <span id="ps-fps-val">60 FPS</span>
            <span id="ps-online-val">1 ON</span>
          </div>
          <div class="ps-leaderboard">
            <div class="ps-lb-title">
              <span>TOP RUNNERS</span>
              <span>KILLS</span>
            </div>
            <div id="ps-lb-list" class="ps-lb-list"></div>
          </div>
          <div id="ps-killfeed" class="ps-killfeed"></div>
        </div>
      </div>

      <!-- DEATH OVERLAY -->
      <div id="ps-death-overlay" class="ps-death-overlay ps-hidden">
        <div class="ps-death-card">
          <h2 class="ps-death-title">SYSTEM SHATTERED</h2>
          <div id="ps-death-killer" class="ps-death-killer">ELIMINATED</div>
          <div class="ps-respawn-track">
            <div id="ps-respawn-fill" class="ps-respawn-fill"></div>
          </div>
          <div id="ps-respawn-text" class="ps-respawn-text">RESPAWNING IN 1.6s</div>
        </div>
      </div>

      <!-- ESC SETTINGS DRAWER -->
      <div id="ps-settings-overlay" class="ps-settings-overlay ps-hidden">
        <div class="ps-settings-card">
          <div class="ps-settings-title">
            <span>SYSTEM PAUSED</span>
            <button id="ps-set-mute" type="button" class="ps-icon-btn">AUDIO: ON [M]</button>
          </div>

          <div class="ps-setting-group">
            <div class="ps-setting-head">
              <span>MOUSE SENSITIVITY</span>
              <span id="ps-set-sens-val">1.00x</span>
            </div>
            <input id="ps-set-sens" class="ps-range" type="range" min="0.2" max="3.0" step="0.05" />
          </div>

          <div class="ps-setting-group">
            <div class="ps-setting-head">
              <span>PIXEL RESOLUTION</span>
            </div>
            <div class="ps-seg-group">
              <button type="button" class="ps-seg-btn" data-pixel-scale="1">1X CRISP</button>
              <button type="button" class="ps-seg-btn" data-pixel-scale="2">2X PIXEL</button>
              <button type="button" class="ps-seg-btn" data-pixel-scale="3">3X RETRO</button>
            </div>
          </div>

          <div class="ps-setting-group">
            <div class="ps-setting-head">
              <span>FIELD OF VIEW</span>
              <span id="ps-set-fov-val">95°</span>
            </div>
            <input id="ps-set-fov" class="ps-range" type="range" min="75" max="110" step="1" />
          </div>

          <div class="ps-setting-group">
            <div class="ps-setting-head">
              <span>MUSIC VOLUME</span>
              <span id="ps-set-music-val">35%</span>
            </div>
            <input id="ps-set-music" class="ps-range" type="range" min="0" max="100" step="1" />
          </div>

          <div class="ps-setting-group">
            <div class="ps-setting-head">
              <span>SFX VOLUME</span>
              <span id="ps-set-sfx-val">70%</span>
            </div>
            <input id="ps-set-sfx" class="ps-range" type="range" min="0" max="100" step="1" />
          </div>

          <div class="ps-setting-group">
            <div class="ps-setting-head">
              <span>CURSOR COLOR</span>
            </div>
            <div id="ps-set-swatches" class="ps-swatches"></div>
          </div>

          <div class="ps-settings-actions">
            <button id="ps-resume-btn" type="button" class="ps-play-btn">RESUME [CLICK]</button>
            <button id="ps-mainmenu-btn" type="button" class="ps-secondary-btn">MENU</button>
          </div>
        </div>
      </div>
    `;
  }
}
