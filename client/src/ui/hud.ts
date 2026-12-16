import {
  AttackKind,
  CURSOR_COLORS,
  CURSOR_COSMETICS,
  MAX_NAME_LENGTH,
  MAX_OVERHEALTH_HP,
  RESPAWN_TIME_S,
  VOID_RESPAWN_TIME_S,
  WORLD_SLASH_CHARGE_S,
  getKillstreakTier,
} from '../../../shared/constants.js';
import type { ConnectionStatus } from '../engine/netClient.js';
import type { GameSettings, HudState } from '../types.js';

const COLOR_NAMES: readonly string[] = [
  'CYBER CYAN',
  'HOT MAGENTA',
  'NEON VIOLET',
  'ACID LIME',
  'SOLAR GOLD',
  'LASER CORAL',
  'ELECTRIC BLUE',
  'PIXEL WHITE',
];

const CHARGE_CIRCUMFERENCE = 2 * Math.PI * 26;
const WS_CHARGE_CIRCUMFERENCE = 2 * Math.PI * 52;
const MAX_DASH_PIPS = 5;
const STREAK_BANNER_TTL_MS = 2800;

export interface HudCallbacks {
  onPlay: (name: string) => void;
  onResume: () => void;
  onReturnToMenu: () => void;
  onSettingsChange: (partial: Partial<GameSettings>) => void;
  onNameChange: (name: string) => void;
  onToggleMute: () => void;
  onSelectStyle: (styleId: number) => void;
  onBuyStyle: (styleId: number) => void;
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
    case AttackKind.WorldSlash:
      return 'WORLD-SLASHED';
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
  private readonly flameVignetteEl: HTMLElement;
  private readonly wsVignetteEl: HTMLElement;
  private readonly dmgVignetteEl: HTMLElement;
  private readonly lowHpVignetteEl: HTMLElement;
  private readonly dmgDirWrapEl: HTMLElement;
  private readonly hitDmgPopEl: HTMLElement;
  private readonly killConfirmEl: HTMLElement;
  private readonly hpDmgPopEl: HTMLElement;
  private readonly streakBannerEl: HTMLElement;
  private readonly streakBannerLabelEl: HTMLElement;
  private readonly streakBannerSubEl: HTMLElement;
  private readonly killcamOverlay: HTMLElement;
  private readonly deathOverlay: HTMLElement;
  private readonly settingsOverlay: HTMLElement;
  private readonly helpCard: HTMLElement;

  // Menu elements
  private readonly nameInput: HTMLInputElement;
  private readonly menuConnPill: HTMLElement;
  private readonly menuConnText: HTMLElement;
  private readonly menuMuteBtn: HTMLButtonElement;
  private readonly menuColorChip: HTMLElement;
  private readonly menuColorNameEl: HTMLElement;
  private readonly menuShopPtsEl: HTMLElement;
  private readonly menuShopGridEl: HTMLElement;
  private readonly menuShopToggleBtn: HTMLButtonElement;

  // Active HUD elements
  private readonly crosshairWrapEl: HTMLElement;
  private readonly crosshairEl: HTMLElement;
  private readonly chargeRingEl: SVGSVGElement;
  private readonly chargeFgEl: SVGCircleElement;
  private readonly wsRingEl: SVGSVGElement;
  private readonly wsFgEl: SVGCircleElement;
  private readonly wsReticleCueEl: HTMLElement;
  private readonly wsBannerEl: HTMLElement;
  private readonly airOrbPromptEl: HTMLElement;
  private readonly hitmarkerEl: HTMLElement;

  private readonly stateBadgesEl: HTMLElement;
  private readonly streakPanelEl: HTMLElement;
  private readonly streakTitleEl: HTMLElement;
  private readonly streakBonusesEl: HTMLElement;
  private readonly speedRowEl: HTMLElement;
  private readonly speedValEl: HTMLElement;
  private readonly hpBoxEl: HTMLElement;
  private readonly hpValEl: HTMLElement;
  private readonly hpFillEl: HTMLElement;
  private readonly shieldFillEl: HTMLElement;
  private readonly dashPipsContainer: HTMLElement;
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

  // Killcam overlay elements
  private readonly kcRecBadgeEl: HTMLElement;
  private readonly kcRecTextEl: HTMLElement;
  private readonly kcSlowmoBadgeEl: HTMLElement;
  private readonly kcKillerRowEl: HTMLElement;
  private readonly kcProgressFillEl: HTMLElement;
  private readonly kcTimerTextEl: HTMLElement;
  private readonly kcModeTextEl: HTMLElement;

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
  private readonly settingsColorNameEl: HTMLElement;
  private readonly settingsShopPtsEl: HTMLElement;
  private readonly settingsShopGridEl: HTMLElement;
  private readonly settingsShopToggleBtn: HTMLButtonElement;
  private readonly pixelBtns: HTMLButtonElement[] = [];

  // Diff caches to avoid DOM thrashing
  private lastLbKey = '';
  private lastKfKey = '';
  private lastTrickTimestamp = -1;
  private lastStreakBannerTs = -1;
  private lastStyleRank = '';
  private lastStateBadgesKey = '';
  private lastMaxDashes = -1;
  private lastFlameLevel = -1;
  private lastStreakHudKey = '';
  private lastKcHeaderKey = '';
  private lastNearAirOrb: 'jump' | 'dash' | 'boost' | null = null;
  private lastHpTextKey = '';
  private lastShopKey = '';
  private lastHitHeavy = false;
  private menuShopOpen = true;
  private settingsShopOpen = true;
  private deathDurationS = RESPAWN_TIME_S;
  private slashAnimTimeout: number | null = null;
  private stylePopTimeout: number | null = null;
  private dmgFlashTimeout: number | null = null;
  private dmgDirTimeout: number | null = null;
  private hpShakeTimeout: number | null = null;
  private hitPopTimeout: number | null = null;
  private killBannerTimeout: number | null = null;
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

    // Query containers
    this.menuOverlay = this.q('#ps-menu-overlay');
    this.hudLayer = this.q('#ps-hud');
    this.flameVignetteEl = this.q('#ps-flame-vignette');
    this.wsVignetteEl = this.q('#ps-ws-vignette');
    this.dmgVignetteEl = this.q('#ps-dmg-vignette');
    this.lowHpVignetteEl = this.q('#ps-low-hp-vignette');
    this.dmgDirWrapEl = this.q('#ps-dmg-dir-wrap');
    this.hitDmgPopEl = this.q('#ps-hit-dmg-pop');
    this.killConfirmEl = this.q('#ps-kill-confirm');
    this.hpDmgPopEl = this.q('#ps-hp-dmg-pop');
    this.streakBannerEl = this.q('#ps-streak-banner');
    this.streakBannerLabelEl = this.q('#ps-streak-banner-label');
    this.streakBannerSubEl = this.q('#ps-streak-banner-sub');
    this.killcamOverlay = this.q('#ps-killcam-overlay');
    this.deathOverlay = this.q('#ps-death-overlay');
    this.settingsOverlay = this.q('#ps-settings-overlay');
    this.helpCard = this.q('#ps-help-card');

    // Menu elements
    this.nameInput = this.q<HTMLInputElement>('#ps-name-input');
    this.menuConnPill = this.q('#ps-menu-conn');
    this.menuConnText = this.q('#ps-menu-conn-text');
    this.menuMuteBtn = this.q<HTMLButtonElement>('#ps-menu-mute');
    this.menuColorChip = this.q('#ps-menu-color-chip');
    this.menuColorNameEl = this.q('#ps-menu-color-name');
    this.menuShopPtsEl = this.q('#ps-menu-shop-pts');
    this.menuShopGridEl = this.q('#ps-menu-shop-grid');
    this.menuShopToggleBtn = this.q<HTMLButtonElement>('#ps-menu-shop-toggle');

    // Active HUD elements
    this.crosshairWrapEl = this.q('#ps-crosshair-wrap');
    this.crosshairEl = this.q('#ps-crosshair');
    this.chargeRingEl = this.q<SVGSVGElement>('#ps-charge-ring');
    this.chargeFgEl = this.q<SVGCircleElement>('#ps-charge-fg');
    this.wsRingEl = this.q<SVGSVGElement>('#ps-ws-ring');
    this.wsFgEl = this.q<SVGCircleElement>('#ps-ws-fg');
    this.wsReticleCueEl = this.q('#ps-ws-reticle-cue');
    this.wsBannerEl = this.q('#ps-ws-banner');
    this.airOrbPromptEl = this.q('#ps-air-orb-prompt');
    this.hitmarkerEl = this.q('#ps-hitmarker');

    this.stateBadgesEl = this.q('#ps-state-badges');
    this.streakPanelEl = this.q('#ps-streak-panel');
    this.streakTitleEl = this.q('#ps-streak-title');
    this.streakBonusesEl = this.q('#ps-streak-bonuses');
    this.speedRowEl = this.q('#ps-speed-row');
    this.speedValEl = this.q('#ps-speed-val');
    this.hpBoxEl = this.q('#ps-hp-box');
    this.hpValEl = this.q('#ps-hp-val');
    this.hpFillEl = this.q('#ps-hp-fill');
    this.shieldFillEl = this.q('#ps-shield-fill');
    this.dashPipsContainer = this.q('#ps-dash-pips');
    this.dashRechargeFillEl = this.q('#ps-dash-recharge-fill');

    for (let i = 0; i < MAX_DASH_PIPS; i++) {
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

    // Killcam overlay
    this.kcRecBadgeEl = this.q('#ps-kc-rec');
    this.kcRecTextEl = this.q('#ps-kc-rec-text');
    this.kcSlowmoBadgeEl = this.q('#ps-kc-slowmo');
    this.kcKillerRowEl = this.q('#ps-kc-killer-row');
    this.kcProgressFillEl = this.q('#ps-kc-progress-fill');
    this.kcTimerTextEl = this.q('#ps-kc-timer-text');
    this.kcModeTextEl = this.q('#ps-kc-mode-text');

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
    this.settingsColorNameEl = this.q('#ps-set-color-name');
    this.settingsShopPtsEl = this.q('#ps-settings-shop-pts');
    this.settingsShopGridEl = this.q('#ps-settings-shop-grid');
    this.settingsShopToggleBtn = this.q<HTMLButtonElement>('#ps-settings-shop-toggle');

    this.root.querySelectorAll<HTMLButtonElement>('[data-pixel-scale]').forEach((btn) => {
      this.pixelBtns.push(btn);
      btn.addEventListener('click', () => {
        const scale = Number(btn.dataset.pixelScale) as 1 | 2 | 3;
        this.callbacks.onSettingsChange({ pixelScale: scale });
      });
    });

    this.bindEvents();
    this.setAssignedColor(0, false);
    this.syncSettings(this.settings);
    this.syncShop(0, [0], 0);
  }

  public showMenu(): void {
    this.menuOverlay.classList.remove('ps-hidden');
    this.hudLayer.classList.add('ps-hidden');
    this.killcamOverlay.classList.add('ps-hidden');
    this.deathOverlay.classList.add('ps-hidden');
    this.flameVignetteEl.className = 'ps-flame-vignette';
    this.wsVignetteEl.style.opacity = '0';
    this.dmgVignetteEl.classList.remove('is-active', 'is-shielded');
    this.lowHpVignetteEl.classList.remove('is-active');
    this.dmgDirWrapEl.classList.remove('is-active');
    this.hitDmgPopEl.classList.remove('is-active', 'is-heavy', 'is-kill');
    this.killConfirmEl.classList.remove('is-active');
    this.hpDmgPopEl.classList.remove('is-active');
    this.hpBoxEl.classList.remove('is-hit');
    this.lastFlameLevel = -1;
    this.lastHitHeavy = false;
    this.streakBannerEl.classList.remove('is-visible');
    this.hideSettings();
  }

  public syncShop(points: number, ownedStyles: readonly number[], equippedStyle: number): void {
    const safePts = Math.max(0, Math.floor(points));
    const ownedKey = ownedStyles.slice().sort((a, b) => a - b).join(',');
    const key = `${safePts}|${equippedStyle}|${ownedKey}`;
    if (key === this.lastShopKey) return;
    this.lastShopKey = key;

    const ptsLabel = `${safePts} PTS`;
    this.menuShopPtsEl.textContent = ptsLabel;
    this.settingsShopPtsEl.textContent = ptsLabel;

    const ownedSet = new Set(ownedStyles);
    const html = CURSOR_COSMETICS.map((item) => {
      const isEquipped = equippedStyle === item.id;
      const isOwned = ownedSet.has(item.id);
      const canAfford = safePts >= item.cost;

      let btnClass = 'ps-shop-btn';
      let btnLabel = '';
      let disabled = false;
      let action = 'equip';

      if (isEquipped) {
        btnClass += ' is-equipped';
        btnLabel = 'EQUIPPED';
        disabled = true;
      } else if (isOwned) {
        btnClass += ' is-equip';
        btnLabel = 'EQUIP';
        action = 'equip';
      } else {
        btnClass += ' is-unlock';
        btnLabel = item.cost === 0 ? 'UNLOCK (FREE)' : `UNLOCK (${item.cost} PTS)`;
        action = 'buy';
        disabled = !canAfford;
      }

      return `<div class="ps-shop-card${isEquipped ? ' is-equipped' : ''}">
        <div>
          <div class="ps-shop-card-top">
            <span class="ps-shop-swatch" style="background:${item.badgeColor};box-shadow:0 0 8px ${item.badgeColor}"></span>
            <span class="ps-shop-name">${escapeHtml(item.name)}</span>
          </div>
          <div class="ps-shop-desc">${escapeHtml(item.desc)}</div>
        </div>
        <button
          type="button"
          class="${btnClass}"
          data-shop-action="${action}"
          data-style-id="${item.id}"
          ${disabled ? 'disabled' : ''}
        >${btnLabel}</button>
      </div>`;
    }).join('');

    this.menuShopGridEl.innerHTML = html;
    this.settingsShopGridEl.innerHTML = html;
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

  public setAssignedColor(colorIndex: number, assigned: boolean): void {
    const safeIdx = Math.max(0, Math.min(CURSOR_COLORS.length - 1, colorIndex | 0));
    const hex = CURSOR_COLORS[safeIdx] ?? CURSOR_COLORS[0];
    const css = hexToCss(hex);
    const label = COLOR_NAMES[safeIdx] ?? `NEON #${safeIdx + 1}`;

    document.documentElement.style.setProperty('--ps-accent', css);

    this.menuColorChip.classList.toggle('is-pending', !assigned);
    this.menuColorNameEl.textContent = assigned ? label : 'AUTO-ASSIGNED';
    this.settingsColorNameEl.textContent = assigned ? label : 'SOLO DEFAULT';
  }

  public syncSettings(settings: GameSettings): void {
    this.settings = { ...settings };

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
    const isVoid = attackKind === 255 || killerName === 'THE VOID';
    this.deathDurationS = isVoid ? VOID_RESPAWN_TIME_S : RESPAWN_TIME_S;
    const verb = isVoid ? 'CONSUMED BY' : `${attackVerb(attackKind)} BY`;
    this.deathKillerEl.innerHTML = `${verb} <span style="color:${color}">${escapeHtml(killerName)}</span>`;
  }

  public triggerCrosshairSlash(kind: number): void {
    this.crosshairEl.classList.remove('is-slash-0', 'is-slash-1', 'is-slash-2', 'is-heavy');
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

  public triggerDamageTaken(damage: number, relAngleDeg: number | null, shielded: boolean): void {
    const dmg = Math.max(1, Math.round(damage));

    this.dmgVignetteEl.classList.remove('is-active', 'is-shielded');
    void this.dmgVignetteEl.offsetWidth;
    this.dmgVignetteEl.classList.add('is-active');
    if (shielded) this.dmgVignetteEl.classList.add('is-shielded');
    if (this.dmgFlashTimeout !== null) window.clearTimeout(this.dmgFlashTimeout);
    this.dmgFlashTimeout = window.setTimeout(() => {
      this.dmgVignetteEl.classList.remove('is-active', 'is-shielded');
      this.dmgFlashTimeout = null;
    }, 360);

    if (relAngleDeg !== null && Number.isFinite(relAngleDeg)) {
      this.dmgDirWrapEl.style.transform = `translate(-50%, -50%) rotate(${relAngleDeg.toFixed(1)}deg)`;
      this.dmgDirWrapEl.classList.remove('is-active');
      void this.dmgDirWrapEl.offsetWidth;
      this.dmgDirWrapEl.classList.add('is-active');
      if (this.dmgDirTimeout !== null) window.clearTimeout(this.dmgDirTimeout);
      this.dmgDirTimeout = window.setTimeout(() => {
        this.dmgDirWrapEl.classList.remove('is-active');
        this.dmgDirTimeout = null;
      }, 650);
    }

    this.hpDmgPopEl.textContent = `-${dmg}`;
    this.hpDmgPopEl.classList.remove('is-active');
    void this.hpDmgPopEl.offsetWidth;
    this.hpDmgPopEl.classList.add('is-active');

    this.hpBoxEl.classList.remove('is-hit');
    void this.hpBoxEl.offsetWidth;
    this.hpBoxEl.classList.add('is-hit');
    if (this.hpShakeTimeout !== null) window.clearTimeout(this.hpShakeTimeout);
    this.hpShakeTimeout = window.setTimeout(() => {
      this.hpBoxEl.classList.remove('is-hit');
      this.hpDmgPopEl.classList.remove('is-active');
      this.hpShakeTimeout = null;
    }, 450);
  }

  public triggerHitConfirm(damage: number, killed: boolean, victimName?: string): void {
    const dmg = Math.max(1, Math.round(damage));
    const heavy = !killed && dmg >= 50;
    this.lastHitHeavy = heavy;

    this.hitDmgPopEl.textContent = killed ? `☠ -${dmg}` : heavy ? `-${dmg}!` : `-${dmg}`;
    this.hitDmgPopEl.classList.remove('is-active', 'is-heavy', 'is-kill');
    void this.hitDmgPopEl.offsetWidth;
    this.hitDmgPopEl.classList.add('is-active');
    if (heavy) this.hitDmgPopEl.classList.add('is-heavy');
    if (killed) this.hitDmgPopEl.classList.add('is-kill');

    if (this.hitPopTimeout !== null) window.clearTimeout(this.hitPopTimeout);
    this.hitPopTimeout = window.setTimeout(() => {
      this.hitDmgPopEl.classList.remove('is-active', 'is-heavy', 'is-kill');
      this.hitPopTimeout = null;
    }, killed ? 650 : 480);

    if (killed) {
      const safeName = victimName ? victimName.toUpperCase() : 'RUNNER';
      this.killConfirmEl.textContent = `☠ ELIMINATED ${safeName}  +1 PT`;
      this.killConfirmEl.classList.remove('is-active');
      void this.killConfirmEl.offsetWidth;
      this.killConfirmEl.classList.add('is-active');
      if (this.killBannerTimeout !== null) window.clearTimeout(this.killBannerTimeout);
      this.killBannerTimeout = window.setTimeout(() => {
        this.killConfirmEl.classList.remove('is-active');
        this.killBannerTimeout = null;
      }, 1450);
    }
  }

  public update(state: HudState, nowMs: number): void {
    const killcamActive = Boolean(state.killcam && state.killcam.active);

    // Keep standard gameplay HUD cleanly hidden during active killcam so center 3D replay is unobstructed
    this.hudLayer.classList.toggle('ps-hidden', killcamActive);
    this.crosshairWrapEl.classList.toggle('ps-hidden', state.dead || killcamActive);

    // Fiery screen border pulse on killstreaks
    const targetFlame = !state.dead && !killcamActive ? Math.max(0, Math.min(4, state.killstreakFlameLevel)) : 0;
    if (targetFlame !== this.lastFlameLevel) {
      this.lastFlameLevel = targetFlame;
      this.flameVignetteEl.className =
        targetFlame >= 1 ? `ps-flame-vignette is-flame-${targetFlame}` : 'ps-flame-vignette';
    }

    // Top-center Killstreak Tier-Up Banner
    if (
      state.killstreakBanner &&
      !killcamActive &&
      nowMs - state.killstreakBanner.timestamp < STREAK_BANNER_TTL_MS
    ) {
      if (state.killstreakBanner.timestamp !== this.lastStreakBannerTs) {
        this.lastStreakBannerTs = state.killstreakBanner.timestamp;
        this.streakBannerEl.style.color = state.killstreakBanner.color;
        this.streakBannerLabelEl.textContent = state.killstreakBanner.label;
        this.streakBannerSubEl.textContent = state.killstreakBanner.sublabel;
        this.streakBannerEl.classList.remove('is-visible');
        void this.streakBannerEl.offsetWidth;
        this.streakBannerEl.classList.add('is-visible');
      }
    } else {
      this.streakBannerEl.classList.remove('is-visible');
    }

    // Killcam Overlay vs Standard Death Overlay
    if (killcamActive && state.killcam) {
      this.wsVignetteEl.style.opacity = '0';
      const kc = state.killcam;
      this.killcamOverlay.classList.remove('ps-hidden');
      this.killcamOverlay.classList.toggle('is-slowmo', kc.slowMo);
      this.deathOverlay.classList.add('ps-hidden');

      this.kcRecBadgeEl.classList.toggle('is-live', !kc.isReplay);
      this.kcRecTextEl.textContent = kc.isReplay ? 'REC // KILLCAM REPLAY' : 'LIVE CAM // KILLCAM';
      this.kcSlowmoBadgeEl.classList.toggle('ps-hidden', !kc.slowMo);

      const kcKey = `${kc.killerName}|${kc.killerColor}|${kc.killerStreak}|${kc.attackKind}`;
      if (kcKey !== this.lastKcHeaderKey) {
        this.lastKcHeaderKey = kcKey;
        const killerCss = hexToCss(kc.killerColor);
        const tier = getKillstreakTier(kc.killerStreak);
        const streakTag =
          kc.killerStreak >= 2
            ? `<span class="ps-kc-streak-tag" style="color:${tier.color}">🔥 ${
                tier.name ? `${tier.name} ` : ''
              }x${kc.killerStreak}</span>`
            : '';
        this.kcKillerRowEl.innerHTML = `
          <span class="ps-kc-verb">${attackVerb(kc.attackKind)} BY</span>
          <span class="ps-kc-killer-name" style="color:${killerCss}">${escapeHtml(kc.killerName)}</span>
          ${streakTag}
        `;
      }

      const pct = Math.max(0, Math.min(100, (kc.remainingS / Math.max(0.1, kc.durationS)) * 100));
      this.kcProgressFillEl.style.width = `${pct.toFixed(1)}%`;
      this.kcTimerTextEl.textContent = `RESPAWNING IN ${kc.remainingS.toFixed(1)}s`;
      this.kcModeTextEl.textContent = kc.slowMo
        ? '0.5X IMPACT SLOW-MO'
        : kc.isReplay
          ? '5.0S REPLAY FEED'
          : 'LIVE TRACKING FEED';
      return;
    }

    this.killcamOverlay.classList.add('ps-hidden');

    // 1. Crosshair Charge Rings (World Slash 5s big ring vs standard Flash Wave ring)
    const wsCharging = !state.dead && state.hasWorldSlash && state.worldSlashCharge > 0.005;
    const wsReady = wsCharging && state.worldSlashCharge >= 0.99;

    if (wsCharging) {
      this.chargeRingEl.classList.remove('is-charging', 'is-max');
      this.wsRingEl.classList.add('is-charging');
      this.wsRingEl.classList.toggle('is-ready', wsReady);
      const wsOffset = WS_CHARGE_CIRCUMFERENCE * (1 - Math.min(1, state.worldSlashCharge));
      this.wsFgEl.style.strokeDashoffset = wsOffset.toFixed(2);
      this.wsVignetteEl.style.opacity = (0.14 + state.worldSlashCharge * 0.86).toFixed(2);

      this.wsReticleCueEl.classList.remove('ps-hidden');
      this.wsReticleCueEl.classList.toggle('is-ready', wsReady);
      if (wsReady) {
        this.wsReticleCueEl.textContent = 'READY — RELEASE RMB TO CLEAVE!';
      } else {
        const pct = Math.round(state.worldSlashCharge * 100);
        this.wsReticleCueEl.textContent = `HOLD RMB ${WORLD_SLASH_CHARGE_S.toFixed(1)}s TO CHARGE // ${pct}%`;
      }
    } else {
      this.wsRingEl.classList.remove('is-charging', 'is-ready');
      this.wsReticleCueEl.classList.add('ps-hidden');
      this.wsVignetteEl.style.opacity = '0';

      const charging = !state.dead && state.rmbCharge > 0.01;
      this.chargeRingEl.classList.toggle('is-charging', charging);
      this.chargeRingEl.classList.toggle('is-max', state.rmbCharge >= 0.96);
      if (charging) {
        const offset = CHARGE_CIRCUMFERENCE * (1 - Math.min(1, state.rmbCharge));
        this.chargeFgEl.style.strokeDashoffset = offset.toFixed(2);
      }
    }

    // World Slash Acquired Banner above bottom-center abilities
    if (state.hasWorldSlash && !state.dead) {
      this.wsBannerEl.classList.remove('ps-hidden');
      this.wsBannerEl.classList.toggle('is-ready', wsReady);
      if (wsReady) {
        this.wsBannerEl.textContent = '⚡ READY — RELEASE RMB TO CLEAVE!';
      } else if (wsCharging) {
        const secs = (state.worldSlashCharge * WORLD_SLASH_CHARGE_S).toFixed(1);
        this.wsBannerEl.textContent = `⚡ CHARGING WORLD SLASH ${secs}s / ${WORLD_SLASH_CHARGE_S.toFixed(1)}s`;
      } else {
        this.wsBannerEl.textContent = `⚡ WORLD SLASH ORB ACQUIRED — HOLD RMB ${WORLD_SLASH_CHARGE_S.toFixed(1)}s`;
      }
    } else {
      this.wsBannerEl.classList.add('ps-hidden');
    }

    // Geometry Dash Aerial Orb Floating Reticle Prompt
    const orbKind = !state.dead ? state.nearAirOrb : null;
    if (orbKind !== this.lastNearAirOrb) {
      this.lastNearAirOrb = orbKind;
      if (orbKind) {
        this.airOrbPromptEl.className = `ps-air-orb-prompt is-${orbKind}`;
        this.airOrbPromptEl.textContent =
          orbKind === 'jump'
            ? '[SPACE] ORB JUMP'
            : orbKind === 'dash'
              ? '[SPACE] ORB DASH'
              : '[SPACE] SKY BOOST';
      } else {
        this.airOrbPromptEl.className = 'ps-air-orb-prompt ps-hidden';
      }
    }

    // 2. Hitmarker
    const showHm = state.hitmarkerTimer > 0;
    if (!showHm) this.lastHitHeavy = false;
    this.hitmarkerEl.classList.toggle('is-active', showHm && !state.hitmarkerKill);
    this.hitmarkerEl.classList.toggle('is-heavy', showHm && !state.hitmarkerKill && this.lastHitHeavy);
    this.hitmarkerEl.classList.toggle('is-kill', showHm && state.hitmarkerKill);

    // 3. Speedometer, Movement State Pills & Active Killstreak Tier Badge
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

    const streakHudKey = `${state.streak}|${state.killstreakTierName}|${state.killstreakColor}|${state.killstreakBonusText}`;
    if (streakHudKey !== this.lastStreakHudKey) {
      this.lastStreakHudKey = streakHudKey;
      if (state.killstreakFlameLevel >= 1 && state.killstreakTierName) {
        this.streakPanelEl.classList.remove('ps-hidden');
        this.streakPanelEl.style.borderColor = state.killstreakColor;
        this.streakTitleEl.style.color = state.killstreakColor;
        this.streakTitleEl.textContent = `🔥 ${state.killstreakTierName} (x${state.streak})`;
        this.streakBonusesEl.textContent = state.killstreakBonusText;
      } else {
        this.streakPanelEl.classList.add('ps-hidden');
      }
    }

    // 4. HP + Shield Overhealth (up to 250) & Dynamic Dash Pips (up to 5)
    const rawHp = Math.max(0, Math.min(MAX_OVERHEALTH_HP, Math.round(state.hp)));
    const baseHp = Math.min(state.maxHp, rawHp);
    const shieldHp = Math.max(0, rawHp - state.maxHp);
    const hpPct = state.maxHp > 0 ? (baseHp / state.maxHp) * 100 : 0;
    const maxShield = Math.max(1, MAX_OVERHEALTH_HP - state.maxHp);
    const shieldPct = Math.min(100, (shieldHp / maxShield) * 100);

    const hpTextKey = `${rawHp}|${state.maxHp}|${shieldHp}`;
    if (hpTextKey !== this.lastHpTextKey) {
      this.lastHpTextKey = hpTextKey;
      if (shieldHp > 0) {
        this.hpValEl.innerHTML = `${rawHp} <span class="ps-shield-badge">// +${shieldHp} SHIELD</span>`;
      } else {
        this.hpValEl.textContent = `${baseHp}/${state.maxHp}`;
      }
    }
    this.hpFillEl.style.width = `${hpPct.toFixed(1)}%`;
    this.shieldFillEl.style.width = `${shieldPct.toFixed(1)}%`;
    this.hpBoxEl.classList.toggle('is-shielded', shieldHp > 0);
    this.hpBoxEl.classList.toggle('is-low-hp', rawHp > 0 && rawHp <= 30);
    this.lowHpVignetteEl.classList.toggle('is-active', !state.dead && !killcamActive && rawHp > 0 && rawHp <= 30);

    const clampedMaxDashes = Math.max(1, Math.min(MAX_DASH_PIPS, state.maxDashes));
    if (clampedMaxDashes !== this.lastMaxDashes) {
      this.lastMaxDashes = clampedMaxDashes;
      this.dashPipsContainer.style.gridTemplateColumns = `repeat(${clampedMaxDashes}, 1fr)`;
      for (let i = 0; i < this.dashPips.length; i++) {
        this.dashPips[i].classList.toggle('ps-hidden', i >= clampedMaxDashes);
      }
    }
    for (let i = 0; i < clampedMaxDashes; i++) {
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
          const streakStr = entry.streak >= 2 ? ` 🔥${entry.streak}` : '';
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

    // 10. Sync shop state (diff-guarded) & Standard Death Overlay
    this.syncShop(state.points, state.ownedStyles, state.equippedStyle);

    if (state.dead) {
      this.deathOverlay.classList.remove('ps-hidden');
      const pct = Math.max(0, Math.min(100, (state.respawnTimer / Math.max(0.1, this.deathDurationS)) * 100));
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

    const handleShopClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('[data-shop-action]') : null;
      if (!target || target.disabled) return;
      const styleId = Number(target.dataset.styleId);
      if (!Number.isFinite(styleId)) return;
      if (target.dataset.shopAction === 'buy') {
        this.callbacks.onBuyStyle(styleId);
      } else if (target.dataset.shopAction === 'equip') {
        this.callbacks.onSelectStyle(styleId);
      }
    };

    this.menuShopGridEl.addEventListener('click', handleShopClick);
    this.settingsShopGridEl.addEventListener('click', handleShopClick);

    this.menuShopToggleBtn.addEventListener('click', () => {
      this.menuShopOpen = !this.menuShopOpen;
      this.menuShopGridEl.classList.toggle('ps-hidden', !this.menuShopOpen);
      this.menuShopToggleBtn.textContent = this.menuShopOpen ? 'HIDE' : 'OPEN';
    });

    this.settingsShopToggleBtn.addEventListener('click', () => {
      this.settingsShopOpen = !this.settingsShopOpen;
      this.settingsShopGridEl.classList.toggle('ps-hidden', !this.settingsShopOpen);
      this.settingsShopToggleBtn.textContent = this.settingsShopOpen ? 'HIDE' : 'OPEN';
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
      <div id="ps-flame-vignette" class="ps-flame-vignette"></div>
      <div id="ps-ws-vignette" class="ps-ws-vignette"></div>
      <div id="ps-dmg-vignette" class="ps-dmg-vignette"></div>
      <div id="ps-low-hp-vignette" class="ps-low-hp-vignette"></div>

      <!-- TOP-CENTER KILLSTREAK TIER-UP BANNER -->
      <div id="ps-streak-banner" class="ps-streak-banner">
        <div id="ps-streak-banner-label" class="ps-streak-banner-label"></div>
        <div id="ps-streak-banner-sub" class="ps-streak-banner-sub"></div>
      </div>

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
              <span class="ps-label">ASSIGNED NEON</span>
              <div id="ps-menu-color-chip" class="ps-color-chip is-pending">
                <span class="ps-color-chip-dot"></span>
                <span id="ps-menu-color-name">AUTO-ASSIGNED</span>
              </div>
            </div>
          </div>

          <div class="ps-controls-grid">
            <div class="ps-ctrl-item"><span>Move (AZERTY/QWERTY)</span><span class="ps-kbd">ZQSD / WASD</span></div>
            <div class="ps-ctrl-item"><span>3-Hit Slash</span><span class="ps-kbd">LMB</span></div>
            <div class="ps-ctrl-item"><span>Jump / Air Orbs</span><span class="ps-kbd">SPACE</span></div>
            <div class="ps-ctrl-item"><span>Flash / World Slash (5s)</span><span class="ps-kbd">HOLD RMB</span></div>
            <div class="ps-ctrl-item"><span>Dash (x3+)</span><span class="ps-kbd">SHIFT / E</span></div>
            <div class="ps-ctrl-item"><span>Uppercut Launch</span><span class="ps-kbd">MOLETTE ↑ / Q</span></div>
            <div class="ps-ctrl-item"><span>Slide / Dash-Slide</span><span class="ps-kbd">CTRL / C</span></div>
            <div class="ps-ctrl-item"><span>Meteor Slam / Nova</span><span class="ps-kbd">MOLETTE ↓ / F</span></div>
          </div>

          <div class="ps-shop-section">
            <div class="ps-shop-head">
              <div class="ps-shop-title-wrap">
                <span class="ps-shop-title">CURSOR SHOP</span>
                <span id="ps-menu-shop-pts" class="ps-shop-pts-pill">0 PTS</span>
                <span class="ps-shop-sub">1 KILL = 1 PT</span>
              </div>
              <button id="ps-menu-shop-toggle" type="button" class="ps-shop-toggle-btn">HIDE</button>
            </div>
            <div id="ps-menu-shop-grid" class="ps-shop-grid"></div>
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
        <div id="ps-crosshair-wrap" class="ps-crosshair-wrap">
          <svg id="ps-ws-ring" class="ps-ws-charge-ring" viewBox="0 0 120 120">
            <circle class="ps-ws-charge-bg" cx="60" cy="60" r="52"></circle>
            <circle id="ps-ws-fg" class="ps-ws-charge-fg" cx="60" cy="60" r="52"></circle>
          </svg>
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
          <div id="ps-dmg-dir-wrap" class="ps-dmg-dir-wrap">
            <div class="ps-dmg-dir-arc"></div>
          </div>
          <div id="ps-hit-dmg-pop" class="ps-hit-dmg-pop"></div>
        </div>
        <div id="ps-air-orb-prompt" class="ps-air-orb-prompt ps-hidden"></div>
        <div id="ps-ws-reticle-cue" class="ps-ws-reticle-cue ps-hidden"></div>
        <div id="ps-kill-confirm" class="ps-kill-confirm"></div>

        <!-- Bottom-Left Vitals, Killstreak Tier & Speed -->
        <div class="ps-bottom-left">
          <div id="ps-state-badges" class="ps-state-badges"></div>
          <div id="ps-streak-panel" class="ps-streak-panel ps-hidden">
            <div id="ps-streak-title" class="ps-streak-title"></div>
            <div id="ps-streak-bonuses" class="ps-streak-bonuses"></div>
          </div>
          <div id="ps-speed-row" class="ps-speed-row">
            <span id="ps-speed-val" class="ps-speed-val">00.0</span>
            <span class="ps-speed-unit">M/S</span>
            <span class="ps-speed-tag">OVERDRIVE</span>
          </div>
          <div id="ps-hp-box" class="ps-panel-box">
            <div class="ps-hp-header">
              <span>INTEGRITY</span>
              <span id="ps-hp-dmg-pop" class="ps-hp-dmg-pop"></span>
              <span id="ps-hp-val">100/100</span>
            </div>
            <div class="ps-hp-track">
              <div id="ps-hp-fill" class="ps-hp-fill"></div>
              <div id="ps-shield-fill" class="ps-shield-fill"></div>
            </div>
            <div class="ps-dash-row">
              <div id="ps-dash-pips" class="ps-dash-pips">
                <div id="ps-dash-pip-0" class="ps-dash-pip is-ready"></div>
                <div id="ps-dash-pip-1" class="ps-dash-pip is-ready"></div>
                <div id="ps-dash-pip-2" class="ps-dash-pip is-ready"></div>
                <div id="ps-dash-pip-3" class="ps-dash-pip is-bonus ps-hidden"></div>
                <div id="ps-dash-pip-4" class="ps-dash-pip is-bonus ps-hidden"></div>
              </div>
              <div class="ps-dash-recharge-track">
                <div id="ps-dash-recharge-fill" class="ps-dash-recharge-fill"></div>
              </div>
            </div>
          </div>
        </div>

        <!-- Bottom-Center Flow & Wheel Cooldowns -->
        <div class="ps-bottom-center">
          <div id="ps-ws-banner" class="ps-ws-banner ps-hidden"></div>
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

      <!-- CYBERPUNK CRT KILLCAM OVERLAY (NON-BLOCKING TOP/BOTTOM BARS) -->
      <div id="ps-killcam-overlay" class="ps-killcam-overlay ps-hidden">
        <span class="ps-kc-bracket tl"></span>
        <span class="ps-kc-bracket tr"></span>
        <span class="ps-kc-bracket bl"></span>
        <span class="ps-kc-bracket br"></span>

        <div class="ps-kc-top-bar">
          <div class="ps-kc-top-left">
            <div id="ps-kc-rec" class="ps-kc-rec">
              <span class="ps-kc-rec-dot"></span>
              <span id="ps-kc-rec-text">REC // KILLCAM REPLAY</span>
            </div>
            <span id="ps-kc-slowmo" class="ps-kc-slowmo ps-hidden">SLOW-MO 0.5X</span>
          </div>
          <span class="ps-kc-cam-tag">CRT-FEED // 20HZ CAPTURE</span>
        </div>

        <div class="ps-kc-bottom-bar">
          <div id="ps-kc-killer-row" class="ps-kc-killer-row"></div>
          <div class="ps-kc-timer-wrap">
            <div class="ps-kc-progress-track">
              <div id="ps-kc-progress-fill" class="ps-kc-progress-fill"></div>
            </div>
            <div class="ps-kc-timer">
              <span id="ps-kc-timer-text">RESPAWNING IN 5.0s</span>
              <span id="ps-kc-mode-text">5.0S REPLAY FEED</span>
            </div>
          </div>
        </div>
      </div>

      <!-- STANDARD DEATH OVERLAY (VOID / SELF-KILL) -->
      <div id="ps-death-overlay" class="ps-death-overlay ps-hidden">
        <div class="ps-death-card">
          <h2 class="ps-death-title">SYSTEM SHATTERED</h2>
          <div id="ps-death-killer" class="ps-death-killer">ELIMINATED</div>
          <div class="ps-respawn-track">
            <div id="ps-respawn-fill" class="ps-respawn-fill"></div>
          </div>
          <div id="ps-respawn-text" class="ps-respawn-text">RESPAWNING IN 1.8s</div>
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
              <span>ASSIGNED NEON COLOR</span>
              <div class="ps-settings-color-chip">
                <span class="ps-color-chip-dot"></span>
                <span id="ps-set-color-name">AUTO-ASSIGNED</span>
              </div>
            </div>
          </div>

          <div class="ps-shop-section">
            <div class="ps-shop-head">
              <div class="ps-shop-title-wrap">
                <span class="ps-shop-title">CURSOR SHOP</span>
                <span id="ps-settings-shop-pts" class="ps-shop-pts-pill">0 PTS</span>
                <span class="ps-shop-sub">1 KILL = 1 PT</span>
              </div>
              <button id="ps-settings-shop-toggle" type="button" class="ps-shop-toggle-btn">HIDE</button>
            </div>
            <div id="ps-settings-shop-grid" class="ps-shop-grid"></div>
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
