'use client';

import { writeSetting } from '@/lib/settings-write';
import { useHashTab } from '@/lib/use-hash-tab';
import { HarnessHealth } from './HarnessHealth';
import { AlertDelivery } from './AlertDelivery';
import { DatabaseHealth } from './DatabaseHealth';
import { PrivacyScrubber } from './PrivacyScrubber';
import { CommonTracesSettings } from './CommonTracesSettings';
import { IntegrationsSettings } from '@/integrations/SettingsSection';
import { PROVIDERS } from '@/lib/mesh-score';
import { PhoneAccess } from './PhoneAccess';
import { EnergyProviderNodes } from './EnergyProviderNodes';
import { resetCoachMarks } from '@/components/CoachMarks';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';

import { useState, useCallback, useEffect, type ReactNode } from 'react';
import { HexColorPicker } from '@/components/HexColorPicker';
import useSWR from 'swr';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import { AVAILABLE_CURRENCIES } from '@unturf/unfirehose-ui/useCurrency';
import { useVault } from '@unturf/unfirehose-ui/VaultProvider';

const SETTINGS_KEYS = {
  accentColor: 'theme_accent_color',
  displayName: 'unfirehose_display_name',
  handle: 'unfirehose_handle',
  bio: 'unfirehose_bio',
  firehoseKey: 'unfirehose_api_key',
  firehosePublicKey: 'unfirehose_public_key',
  firehoseEndpoint: 'unfirehose_endpoint',
  firehoseEnabled: 'unfirehose_enabled',
  scrobbleEnabled: 'unfirehose_scrobble',
  // Mesh defaults
  meshDefaultIspCost: 'mesh_default_isp_cost',
  meshDefaultElectricity: 'mesh_default_electricity_kwh',
  meshDefaultProvider: 'mesh_default_provider',
  meshDefaultLinkMbps: 'mesh_default_link_mbps',
  meshCurrencyOracle: 'mesh_currency_oracle',
  meshGeoipAuto: 'mesh_geoip_auto',
  displayCurrency: 'display_currency',
};

const TABS = ['General', 'Harnesses', 'Database', 'Appearance', 'Mesh', 'Connection', 'Alerts', 'API Keys', 'Phone', 'Integrations'] as const;
type SettingsTab = (typeof TABS)[number];
type SettingsMap = Record<string, string> | undefined;
type SaveSetting = (key: string, value: string) => void;

function readSetting(settings: SettingsMap, key: string, fallback = ''): string {
  return settings?.[key] ?? fallback;
}

function useLightMode() {
  const [lightMode, setLightMode] = useState(false);

  /* eslint-disable react-hooks/set-state-in-effect -- sync from localStorage on mount */
  useEffect(() => {
    const saved = localStorage.getItem('unfirehose_light_mode');
    if (saved === 'true') {
      setLightMode(true);
      document.documentElement.classList.add('light');
      document.documentElement.classList.remove('dark');
    }
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  const toggleTheme = useCallback(() => {
    setLightMode((prev) => {
      const next = !prev;
      localStorage.setItem('unfirehose_light_mode', String(next));
      document.documentElement.classList.toggle('light', next);
      document.documentElement.classList.toggle('dark', !next);
      return next;
    });
  }, []);

  return { lightMode, toggleTheme };
}

export default function SettingsPage() {
  const { data: settings, mutate } = useSWR('/api/settings', fetcher);
  const { data: activity } = useSWR('/api/projects/activity?days=30', fetcher);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const { lightMode, toggleTheme } = useLightMode();
  const [activeTab, setActiveTab] = useHashTab<SettingsTab>(TABS, 'General');
  const vault = useVault();

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }, []);

  const saveSetting = useCallback(
    async (key: string, value: string) => {
      setSaving(true);
      // Optimistic update — merge into SWR cache without refetch to avoid resetting inputs
      await writeSetting(mutate, key, value);
      setSaving(false);
      showToast('Saved');
    },
    [mutate, showToast]
  );

  const handle = readSetting(settings, SETTINGS_KEYS.handle);
  const scrobbleEnabled = readSetting(settings, SETTINGS_KEYS.scrobbleEnabled) === 'true';
  const projectCount = activity?.length ?? 0;
  const totalPrompts = activity
    ? activity.reduce((s: number, p: { user_messages?: number }) => s + (p.user_messages ?? 0), 0)
    : 0;

  const tabRenderers: Record<SettingsTab, () => ReactNode> = {
    General: () => (
      <GeneralTab
        settings={settings}
        projectCount={projectCount}
        totalPrompts={totalPrompts}
        onSave={saveSetting}
        onOpenHarnesses={() => setActiveTab('Harnesses')}
        onShowToast={showToast}
      />
    ),
    Harnesses: () => <HarnessHealth />,
    Database: () => (
      <div className="space-y-6">
        <DatabaseHealth />
        <PrivacyScrubber />
      </div>
    ),
    Appearance: () => (
      <AppearanceTab
        settings={settings}
        lightMode={lightMode}
        onToggleTheme={toggleTheme}
        onSave={saveSetting}
      />
    ),
    Mesh: () => <MeshTab settings={settings} onSave={saveSetting} />,
    Connection: () => <ConnectionTab settings={settings} onSave={saveSetting} />,
    Alerts: () => <AlertDelivery />,
    'API Keys': () => <ApiKeysTab settings={settings} unlocked={vault.unlocked} onSave={saveSetting} />,
    Phone: () => <PhoneAccess />,
    Integrations: () => <IntegrationsSettings />,
  };

  return (
    <div className="space-y-6">
      <PageContext
        pageType="settings"
        summary={`Settings. Handle: ${handle || 'not set'}. Scrobble: ${scrobbleEnabled ? 'on' : 'off'}.`}
        metrics={{
          scrobble: scrobbleEnabled ? 1 : 0,
          projects: projectCount,
          total_prompts: totalPrompts,
        }}
      />

      {toast && (
        <div className="fixed top-4 right-4 bg-[var(--color-accent)] text-black px-4 py-2 rounded text-base font-bold z-50">
          {toast}
        </div>
      )}

      {/* Tabs */}
      {/* Ten tabs: on a phone the strip scrolls in place, not the page. */}
      <div className="flex gap-1 border-b border-[var(--color-border)] overflow-x-auto">
        {TABS.map(tab => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`px-4 py-2 text-sm font-medium transition-colors cursor-pointer -mb-px ${
              activeTab === tab
                ? 'border-b-2 border-[var(--color-accent)] text-[var(--color-accent)]'
                : 'text-[var(--color-muted)] hover:text-[var(--color-foreground)]'
            }`}
          >
            {tab === 'API Keys' && !vault.unlocked ? '\u{1F510} ' : ''}{tab}
          </button>
        ))}
      </div>

      {tabRenderers[activeTab]()}

      {saving && (
        <div className="text-base text-[var(--color-muted)]">Saving...</div>
      )}
    </div>
  );
}

function GeneralTab({
  settings,
  projectCount,
  totalPrompts,
  onSave,
  onOpenHarnesses,
  onShowToast,
}: {
  settings: SettingsMap;
  projectCount: number;
  totalPrompts: number;
  onSave: SaveSetting;
  onOpenHarnesses: () => void;
  onShowToast: (msg: string) => void;
}) {
  const systemUser = readSetting(settings, '_system_username');
  const displayName = readSetting(settings, SETTINGS_KEYS.displayName);
  const handle = readSetting(settings, SETTINGS_KEYS.handle);
  const bio = readSetting(settings, SETTINGS_KEYS.bio);
  const gitAutoPush = readSetting(settings, 'git_auto_push', 'true') !== 'false';

  return (
    <div className="space-y-6">
      {/* Profile + Local Data + Git */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Profile */}
        <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-4">
          <h3 className="text-base font-bold text-[var(--color-muted)]">Profile</h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-base text-[var(--color-muted)] block mb-1">Display Name</label>
              <input
                type="text"
                defaultValue={displayName}
                placeholder={systemUser}
                className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base"
                onBlur={(e) => {
                  if (e.target.value !== displayName) onSave(SETTINGS_KEYS.displayName, e.target.value);
                }}
              />
            </div>
            <div>
              <label className="text-base text-[var(--color-muted)] block mb-1">Handle</label>
              <div className="flex items-center">
                <span className="text-[var(--color-muted)] text-base mr-1">@</span>
                <input
                  type="text"
                  defaultValue={handle}
                  placeholder={systemUser}
                  className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base font-mono"
                  onBlur={(e) => {
                    if (e.target.value !== handle) onSave(SETTINGS_KEYS.handle, e.target.value);
                  }}
                />
              </div>
            </div>
          </div>
          <div>
            <label className="text-base text-[var(--color-muted)] block mb-1">Bio</label>
            <textarea
              defaultValue={bio}
              placeholder="building things with machines"
              rows={2}
              className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base resize-none"
              onBlur={(e) => {
                if (e.target.value !== bio) onSave(SETTINGS_KEYS.bio, e.target.value);
              }}
            />
          </div>
          {projectCount > 0 && (
            <div className="text-base text-[var(--color-muted)]">
              {projectCount} projects — {totalPrompts.toLocaleString()} prompts (30d)
            </div>
          )}
        </div>

        <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-3">
          <h3 className="text-base font-bold text-[var(--color-muted)]">Local Data</h3>
          <div className="text-base text-[var(--color-muted)] space-y-1">
            <div>Database: <span className="text-[var(--color-foreground)] font-mono">~/.unfirehose/unfirehose.db</span></div>
            <div>Sessions: every harness on the <button type="button" className="text-[var(--color-accent)] hover:underline cursor-pointer" onClick={onOpenHarnesses}>Harnesses</button> tab</div>
          </div>
          <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--color-border)]">
            <span className="text-base text-[var(--color-muted)]">Page hints (Dashboard, Tokens, Projects, Permacomputer)</span>
            <button
              type="button"
              className="px-3 py-1 text-sm rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] cursor-pointer"
              onClick={() => { resetCoachMarks(); onShowToast('Hints will show again on each page'); }}
            >
              Show hints again
            </button>
          </div>
        </div>

        <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-3">
          <h3 className="text-base font-bold text-[var(--color-muted)]">Git</h3>
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={gitAutoPush}
              onChange={(e) => onSave('git_auto_push', e.target.checked ? 'true' : 'false')}
              className="accent-[var(--color-accent)]"
            />
            <span className="text-sm">Auto-push after commit</span>
            <span className="text-xs text-[var(--color-muted)]">When committing from the app, automatically push to remote</span>
          </label>
        </div>
      </div>
    </div>
  );
}

function AppearanceTab({
  settings,
  lightMode,
  onToggleTheme,
  onSave,
}: {
  settings: SettingsMap;
  lightMode: boolean;
  onToggleTheme: () => void;
  onSave: SaveSetting;
}) {
  const accentColor = readSetting(settings, SETTINGS_KEYS.accentColor, '#d40000');
  const currencies = readSetting(settings, SETTINGS_KEYS.displayCurrency, 'USD').split(',').filter(Boolean);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-[var(--color-muted)]">Accent Color</h3>
            <button
              onClick={onToggleTheme}
              className="px-3 py-1.5 text-sm font-bold rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] transition-colors cursor-pointer"
            >
              {lightMode ? 'Light Mode' : 'Dark Mode'}
            </button>
          </div>
          <HexColorPicker value={accentColor} settingKey={SETTINGS_KEYS.accentColor} />
        </div>

        <CurrencyPicker
          selected={currencies}
          onChange={(codes) => onSave(SETTINGS_KEYS.displayCurrency, codes.join(','))}
        />
      </div>
    </div>
  );
}

function MeshTab({ settings, onSave }: { settings: SettingsMap; onSave: SaveSetting }) {
  const meshDefaultIspCost = readSetting(settings, SETTINGS_KEYS.meshDefaultIspCost, '110');
  const meshDefaultElectricity = readSetting(settings, SETTINGS_KEYS.meshDefaultElectricity, '0.12');
  const meshDefaultProvider = readSetting(settings, SETTINGS_KEYS.meshDefaultProvider, 'home');
  const meshDefaultLinkMbps = readSetting(settings, SETTINGS_KEYS.meshDefaultLinkMbps, '100');
  const meshCurrencyOracle = readSetting(settings, SETTINGS_KEYS.meshCurrencyOracle) !== 'false';
  const meshGeoipAuto = readSetting(settings, SETTINGS_KEYS.meshGeoipAuto) !== 'false';

  return (
    <div className="space-y-6">
      <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-4">
        <h3 className="text-base font-bold text-[var(--color-muted)]">Mesh Defaults</h3>
        <p className="text-base text-[var(--color-muted)]">
          Default values for new nodes. Per-node overrides in Permacomputer → node Economics tab.
        </p>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-base text-[var(--color-muted)] block mb-1">ISP Cost ($/mo)</label>
            <input
              type="number"
              defaultValue={meshDefaultIspCost}
              className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base font-mono"
              onBlur={(e) => {
                if (e.target.value !== meshDefaultIspCost) onSave(SETTINGS_KEYS.meshDefaultIspCost, e.target.value);
              }}
            />
          </div>
          <div>
            <label className="text-base text-[var(--color-muted)] block mb-1">Electricity ($/kWh)</label>
            <input
              type="number"
              step="0.01"
              defaultValue={meshDefaultElectricity}
              className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base font-mono"
              onBlur={(e) => {
                if (e.target.value !== meshDefaultElectricity) onSave(SETTINGS_KEYS.meshDefaultElectricity, e.target.value);
              }}
            />
          </div>
          <div>
            <label className="text-base text-[var(--color-muted)] block mb-1">Default Provider</label>
            <select
              defaultValue={meshDefaultProvider}
              className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base"
              onChange={(e) => onSave(SETTINGS_KEYS.meshDefaultProvider, e.target.value)}
            >
              {MESH_PROVIDERS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </div>
          <div>
            <label className="text-base text-[var(--color-muted)] block mb-1">Link Speed (Mbps)</label>
            <input
              type="number"
              defaultValue={meshDefaultLinkMbps}
              className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base font-mono"
              onBlur={(e) => {
                if (e.target.value !== meshDefaultLinkMbps) onSave(SETTINGS_KEYS.meshDefaultLinkMbps, e.target.value);
              }}
            />
          </div>
        </div>

        <div className="flex items-center gap-6">
          <label className="flex items-center gap-2 text-base">
            <input
              type="checkbox"
              checked={meshGeoipAuto}
              className="accent-[var(--color-accent)]"
              onChange={(e) => onSave(SETTINGS_KEYS.meshGeoipAuto, String(e.target.checked))}
            />
            <span className={meshGeoipAuto ? 'text-[var(--color-accent)]' : 'text-[var(--color-muted)]'}>
              Auto GeoIP from egress
            </span>
          </label>
          <label className="flex items-center gap-2 text-base">
            <input
              type="checkbox"
              checked={meshCurrencyOracle}
              className="accent-[var(--color-accent)]"
              onChange={(e) => onSave(SETTINGS_KEYS.meshCurrencyOracle, String(e.target.checked))}
            />
            <span className={meshCurrencyOracle ? 'text-[var(--color-accent)]' : 'text-[var(--color-muted)]'}>
              Currency Oracle
            </span>
          </label>
        </div>

        <GeoRegionOverrides settings={settings} saveSetting={onSave} />
      </div>

      <EnergyProviderNodes settings={settings} onSave={onSave} />
    </div>
  );
}

function ConnectionTab({ settings, onSave }: { settings: SettingsMap; onSave: SaveSetting }) {
  const firehoseKey = readSetting(settings, SETTINGS_KEYS.firehoseKey);
  const firehosePublicKey = readSetting(settings, SETTINGS_KEYS.firehosePublicKey);
  const firehoseEndpoint = readSetting(settings, SETTINGS_KEYS.firehoseEndpoint, 'https://api.unfirehose.org');
  const firehoseEnabled = readSetting(settings, SETTINGS_KEYS.firehoseEnabled) === 'true';

  return (
    <div className="space-y-6">
      <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-[var(--color-muted)]">Connection</h3>
          <label className="flex items-center gap-2 text-base">
            <input
              type="checkbox"
              checked={firehoseEnabled}
              className="accent-[var(--color-accent)]"
              onChange={(e) => onSave(SETTINGS_KEYS.firehoseEnabled, String(e.target.checked))}
            />
            <span className={firehoseEnabled ? 'text-[var(--color-accent)]' : 'text-[var(--color-muted)]'}>
              {firehoseEnabled ? 'Connected' : 'Disconnected'}
            </span>
          </label>
        </div>

        <div className="space-y-3">
          <div>
            <label className="text-base text-[var(--color-muted)] block mb-1">Endpoint</label>
            <input
              type="url"
              defaultValue={firehoseEndpoint}
              placeholder="https://api.unfirehose.org"
              className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base"
              onBlur={(e) => {
                if (e.target.value && e.target.value !== firehoseEndpoint) {
                  onSave(SETTINGS_KEYS.firehoseEndpoint, e.target.value);
                }
              }}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-base text-[var(--color-muted)] block mb-1">Public Key</label>
              <input
                type="text"
                defaultValue={firehosePublicKey}
                placeholder="unfh-pk-..."
                className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base font-mono"
                onBlur={(e) => {
                  if (e.target.value && e.target.value !== firehosePublicKey) {
                    onSave(SETTINGS_KEYS.firehosePublicKey, e.target.value);
                  }
                }}
              />
            </div>
            <div>
              <label className="text-base text-[var(--color-muted)] block mb-1">Secret Key</label>
              <input
                type="password"
                defaultValue={firehoseKey}
                placeholder="unfh-sk-..."
                className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-2 text-base font-mono"
                onBlur={(e) => {
                  if (e.target.value && e.target.value !== firehoseKey) {
                    onSave(SETTINGS_KEYS.firehoseKey, e.target.value);
                  }
                }}
              />
            </div>
          </div>
        </div>

        {firehoseEnabled && firehoseKey && (
          <div className="space-y-2">
            <div className="text-base font-bold text-[var(--color-muted)]">Hoses</div>
            <div className="grid grid-cols-2 gap-2">
              <HoseToggle
                label="Social Timeline"
                desc="Posts, status, blogs from network"
                settingKey="unfirehose_hose_social"
                settings={settings}
                onSave={onSave}
              />
              <HoseToggle
                label="Project Showcases"
                desc="Ship announcements, repo links"
                settingKey="unfirehose_hose_projects"
                settings={settings}
                onSave={onSave}
              />
              <HoseToggle
                label="Thinking Stream"
                desc="Share reasoning with followers"
                settingKey="unfirehose_hose_thinking"
                settings={settings}
                onSave={onSave}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ApiKeysTab({
  settings,
  unlocked,
  onSave,
}: {
  settings: SettingsMap;
  unlocked: boolean;
  onSave: SaveSetting;
}) {
  return (
    <div className="space-y-6">
      <CommonTracesSettings />
      {!unlocked ? (
        <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-8 text-center space-y-4">
          <div className="text-4xl">{'\u{1F510}'}</div>
          <h3 className="text-lg font-bold">Vault Locked</h3>
          <p className="text-sm text-[var(--color-muted)]">
            Unlock your vault to view and manage API keys. Keys are encrypted in your browser and never sent to the server.
          </p>
          <VaultUnlockInline />
        </div>
      ) : (
        <LlmProviders
          endpoint={readSetting(settings, 'llm_commit_endpoint')}
          model={readSetting(settings, 'llm_commit_model')}
          onSave={onSave}
        />
      )}
    </div>
  );
}

function HoseToggle({
  label,
  desc,
  settingKey,
  settings,
  onSave,
}: {
  label: string;
  desc: string;
  settingKey: string;
  settings: Record<string, string> | undefined;
  onSave: (key: string, value: string) => void;
}) {
  const enabled = settings?.[settingKey] === 'true';

  return (
    <div
      className={`rounded border p-2 cursor-pointer transition-colors ${
        enabled
          ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/10'
          : 'border-[var(--color-border)] hover:border-[var(--color-muted)]'
      }`}
      onClick={() => onSave(settingKey, String(!enabled))}
    >
      <div className="flex items-center gap-2">
        <span className={`text-base font-bold ${enabled ? 'text-[var(--color-accent)]' : 'text-[var(--color-foreground)]'}`}>
          {label}
        </span>
        {enabled && <span className="text-[var(--color-accent)] text-base">on</span>}
      </div>
      <div className="text-base text-[var(--color-muted)]">{desc}</div>
    </div>
  );
}

const MESH_PROVIDERS = PROVIDERS;

const DEFAULT_REGIONS = [
  { key: 'us-east', label: 'US East', electricityKwh: '0.31' },
  { key: 'us-west', label: 'US West', electricityKwh: '0.28' },
  { key: 'us-midwest', label: 'US Midwest', electricityKwh: '0.24' },
  { key: 'us-south', label: 'US South', electricityKwh: '0.22' },
  { key: 'eu-west', label: 'EU West', electricityKwh: '0.45' },
  { key: 'eu-central', label: 'EU Central', electricityKwh: '0.48' },
  { key: 'eu-north', label: 'EU North', electricityKwh: '0.35' },
  { key: 'ap-east', label: 'AP East (Japan/Korea)', electricityKwh: '0.38' },
  { key: 'ap-south', label: 'AP South (India)', electricityKwh: '0.18' },
  { key: 'ap-southeast', label: 'AP Southeast', electricityKwh: '0.25' },
  { key: 'sa-east', label: 'SA East (Brazil)', electricityKwh: '0.26' },
  { key: 'oc', label: 'Oceania (Australia)', electricityKwh: '0.40' },
];

function GeoRegionOverrides({ settings, saveSetting }: {
  settings: Record<string, string> | undefined;
  saveSetting: (key: string, value: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        className="text-base text-[var(--color-muted)] hover:text-[var(--color-foreground)] transition-colors cursor-pointer"
      >
        {expanded ? '▾' : '▸'} Geo-region electricity overrides
      </button>
      {expanded && (
        <div className="mt-3 grid grid-cols-2 md:grid-cols-3 gap-2">
          {DEFAULT_REGIONS.map(region => {
            const settingKey = `mesh_region_electricity_${region.key}`;
            const current = settings?.[settingKey] ?? region.electricityKwh;
            return (
              <div key={region.key} className="flex items-center gap-2">
                <span className="text-base text-[var(--color-muted)] w-28 truncate">{region.label}</span>
                <div className="flex items-center gap-1">
                  <span className="text-base text-[var(--color-muted)]">$</span>
                  <input
                    type="number"
                    step="0.01"
                    defaultValue={current}
                    className="w-16 bg-[var(--color-background)] border border-[var(--color-border)] rounded px-2 py-1 text-base font-mono"
                    onBlur={(e) => {
                      if (e.target.value !== current) saveSetting(settingKey, e.target.value);
                    }}
                  />
                  <span className="text-base text-[var(--color-muted)]">/kWh</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const PROVIDER_PRESETS = [
  { id: 'anthropic', name: 'Anthropic', endpoint: 'https://api.anthropic.com/v1/messages', type: 'anthropic' as const, placeholder: 'sk-ant-...', defaultModel: 'claude-haiku-5-5', models: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5-5'] },
  { id: 'openai', name: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', type: 'openai-compatible' as const, placeholder: 'sk-...', defaultModel: 'gpt-4o-mini', models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1-mini', 'o3-mini'] },
  { id: 'google', name: 'Google Gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', type: 'openai-compatible' as const, placeholder: 'AIza...', defaultModel: 'gemini-2.5-flash', models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { id: 'groq', name: 'Groq', endpoint: 'https://api.groq.com/openai/v1/chat/completions', type: 'openai-compatible' as const, placeholder: 'gsk_...', defaultModel: 'llama-3.3-70b-versatile', models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'mixtral-8x7b-32768'] },
  { id: 'together', name: 'Together', endpoint: 'https://api.together.xyz/v1/chat/completions', type: 'openai-compatible' as const, placeholder: 'tok_...', defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', models: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Qwen/Qwen2.5-Coder-32B-Instruct'] },
  { id: 'deepseek', name: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1/chat/completions', type: 'openai-compatible' as const, placeholder: 'sk-...', defaultModel: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-coder', 'deepseek-reasoner'] },
  { id: 'ollama', name: 'Ollama (local)', endpoint: 'http://localhost:11434/v1/chat/completions', type: 'openai-compatible' as const, placeholder: '', defaultModel: 'llama3.1:8b', models: [] },
  { id: 'custom', name: 'Custom endpoint', endpoint: '', type: 'openai-compatible' as const, placeholder: 'sk-...', defaultModel: '', models: [] },
];

function VaultUnlockInline() {
  const vault = useVault();
  const [pw, setPw] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const isNew = !vault.exists;

  async function submit() {
    setError('');
    if (isNew && pw.length < 8) { setError('Password must be at least 8 characters'); return; }
    if (!pw) { setError('Enter a password'); return; }
    setLoading(true);
    try {
      if (isNew) { await vault.create(pw); }
      else {
        const ok = await vault.unlock(pw);
        if (!ok) setError('Wrong password');
      }
    } catch { setError('Something went wrong'); }
    setLoading(false);
  }

  return (
    <div className="max-w-xs mx-auto space-y-3">
      <input
        type="password"
        value={pw}
        onChange={(e) => setPw(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
        placeholder={isNew ? 'Choose a password (8+ chars)' : 'Vault password'}
        autoFocus
        className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded-lg px-4 py-3 text-base text-center focus:outline-none focus:border-[var(--color-accent)]"
      />
      {error && <div className="text-sm text-[var(--color-error)]">{error}</div>}
      <button
        onClick={submit}
        disabled={loading}
        className="w-full px-4 py-2 text-sm font-bold bg-[var(--color-accent)] text-[var(--color-background)] rounded-lg hover:opacity-90 transition-opacity disabled:opacity-40 cursor-pointer"
      >
        {loading ? 'Working...' : isNew ? 'Create Vault' : 'Unlock'}
      </button>
    </div>
  );
}

// Secret fallback providers — hidden from UI
const SECRET_PROVIDER_IDS = ['qwen-mesh', 'hermes-mesh'];

type ProviderPreset = (typeof PROVIDER_PRESETS)[number];

interface DetectedProvider {
  id: string;
  name: string;
  source: string;
  ready: boolean;
  model?: string;
  detail?: string;
}

function AutoDetectedProviders({ providers }: { providers: DetectedProvider[] }) {
  if (providers.length === 0) return null;
  const visible = providers.filter(p => p.source === 'filesystem' && !SECRET_PROVIDER_IDS.includes(p.id));
  return (
    <div className="space-y-2">
      <div className="text-xs font-bold text-[var(--color-muted)] uppercase tracking-wider">Auto-detected</div>
      {visible.map((p) => (
        <div
          key={p.id}
          className={`rounded border p-3 ${
            p.ready
              ? 'border-[var(--color-accent)]/30 bg-[var(--color-accent)]/5'
              : 'border-[var(--color-border)] opacity-60'
          }`}
        >
          <div className="flex items-center gap-2">
            <span className={`w-2 h-2 rounded-full ${p.ready ? 'bg-[var(--color-accent)]' : 'bg-[var(--color-error)]'}`} />
            <span className="text-sm font-bold">{p.name}</span>
            <span className="text-xs text-[var(--color-muted)] ml-auto font-mono">{p.model}</span>
          </div>
          {p.detail && (
            <div className="text-xs text-[var(--color-muted)] mt-1">{p.detail}</div>
          )}
        </div>
      ))}
    </div>
  );
}

function ProviderConfigCard({
  preset,
  isCustom,
  isLocal,
  editEndpoint,
  setEditEndpoint,
  editKey,
  vaultKeyId,
  editModel,
  setEditModel,
  onSave,
  onClear,
  onSaveKey,
}: {
  preset: ProviderPreset;
  isCustom: boolean;
  isLocal: boolean;
  editEndpoint: string;
  setEditEndpoint: (v: string) => void;
  editKey: string;
  vaultKeyId: string;
  editModel: string;
  setEditModel: (v: string) => void;
  onSave: SaveSetting;
  onClear: () => void;
  onSaveKey: (id: string, val: string) => void;
}) {
  return (
    <div className="space-y-3 border border-[var(--color-border)] rounded p-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-bold text-[var(--color-muted)]">{preset.name}</span>
        <button onClick={onClear} className="text-xs text-[var(--color-muted)] hover:text-[var(--color-error)] cursor-pointer">
          Clear
        </button>
      </div>

      {/* Endpoint — editable for custom, read-only for presets */}
      {isCustom ? (
        <div>
          <label className="text-xs text-[var(--color-muted)] block mb-1">Endpoint</label>
          <input
            type="url"
            value={editEndpoint}
            onChange={(e) => setEditEndpoint(e.target.value)}
            placeholder="https://your-api.com/v1/chat/completions"
            className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-1.5 text-sm font-mono"
            onBlur={() => onSave('llm_commit_endpoint', editEndpoint)}
          />
        </div>
      ) : (
        <div className="text-xs font-mono text-[var(--color-muted)] truncate">{preset.endpoint}</div>
      )}

      {/* API Key — stored in encrypted browser vault */}
      {!isLocal && (
        <div>
          <label className="text-xs text-[var(--color-muted)] block mb-1">API Key <span className="text-xs text-[var(--color-muted)]">(encrypted in browser)</span></label>
          <input
            type="password"
            defaultValue={editKey}
            placeholder={preset.placeholder || 'sk-...'}
            className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-1.5 text-sm font-mono"
            onBlur={(e) => {
              const val = e.target.value;
              if (val !== editKey) onSaveKey(vaultKeyId, val);
            }}
          />
        </div>
      )}

      {/* Model */}
      <div>
        <label className="text-xs text-[var(--color-muted)] block mb-1">Model</label>
        {preset.models.length > 0 ? (
          <select
            value={editModel || preset.defaultModel}
            onChange={(e) => { setEditModel(e.target.value); onSave('llm_commit_model', e.target.value); }}
            className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-1.5 text-sm font-mono"
          >
            {preset.models.map(m => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            value={editModel}
            onChange={(e) => setEditModel(e.target.value)}
            placeholder={preset.defaultModel || 'model-name'}
            className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-1.5 text-sm font-mono"
            onBlur={() => onSave('llm_commit_model', editModel)}
          />
        )}
      </div>

      {isLocal && (
        <div className="text-xs text-[var(--color-muted)]">No API key needed for local endpoints</div>
      )}
    </div>
  );
}

function LlmProviders({
  endpoint,
  model,
  onSave,
}: {
  endpoint: string;
  model: string;
  onSave: SaveSetting;
}) {
  const vault = useVault();
  const { data: providerData } = useSWR('/api/llm/providers', fetcher);
  const detected: DetectedProvider[] = providerData?.providers ?? [];

  // Determine which preset matches current config
  const activePreset = PROVIDER_PRESETS.find(p => p.endpoint && endpoint === p.endpoint)?.id
    ?? (endpoint ? 'custom' : '');
  const [selectedPreset, setSelectedPreset] = useState(activePreset);
  const [editEndpoint, setEditEndpoint] = useState(endpoint);
  const [editModel, setEditModel] = useState(model);

  // API key comes from vault, keyed by provider preset id
  const vaultKeyId = selectedPreset || 'custom';
  const editKey = vault.getKey(vaultKeyId);

  function selectPreset(presetId: string) {
    setSelectedPreset(presetId);
    const preset = PROVIDER_PRESETS.find(p => p.id === presetId);
    if (!preset) return;
    if (preset.endpoint) {
      setEditEndpoint(preset.endpoint);
      onSave('llm_commit_endpoint', preset.endpoint);
    }
    if (preset.defaultModel && !editModel) {
      setEditModel(preset.defaultModel);
      onSave('llm_commit_model', preset.defaultModel);
    }
    // Store preferred provider in vault
    vault.setPreferred(presetId);
  }

  function clearProvider() {
    setSelectedPreset('');
    setEditEndpoint('');
    setEditModel('');
    onSave('llm_commit_endpoint', '');
    onSave('llm_commit_model', '');
    if (vaultKeyId) vault.removeKey(vaultKeyId);
  }

  const currentPreset = PROVIDER_PRESETS.find(p => p.id === selectedPreset);
  const isLocal = editEndpoint.includes('localhost') || editEndpoint.includes('127.0.0.1');

  return (
    <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-4">
      <h3 className="text-base font-bold text-[var(--color-muted)]">LLM Providers</h3>
      <p className="text-xs text-[var(--color-muted)]">
        Used for commit message generation, code suggestions, and more. Configure your own keys or use auto-detected providers.
        Priority: your keys &gt; Claude Max OAuth &gt; mesh fallbacks.
      </p>

      {/* Vault status */}
      <div className="flex items-center justify-between text-xs">
        <span className="text-[var(--color-accent)]">{'\u{1F513}'} Vault unlocked — keys encrypted in browser</span>
        <button
          onClick={vault.lock}
          className="text-xs text-[var(--color-muted)] hover:text-[var(--color-error)] cursor-pointer"
        >
          Lock vault
        </button>
      </div>

      <AutoDetectedProviders providers={detected} />

      {/* Provider picker */}
      <div className="space-y-3">
        <div className="text-xs font-bold text-[var(--color-muted)] uppercase tracking-wider">Bring your own keys</div>
        <div className="grid grid-cols-4 gap-2">
          {PROVIDER_PRESETS.map(p => (
            <button
              key={p.id}
              onClick={() => selectPreset(p.id)}
              className={`px-2 py-1.5 text-xs rounded border cursor-pointer transition-colors ${
                selectedPreset === p.id
                  ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-foreground)] font-bold'
                  : 'border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-foreground)] hover:border-[var(--color-accent)]/30'
              }`}
            >
              {p.name}
            </button>
          ))}
        </div>

        {selectedPreset && currentPreset && (
          <ProviderConfigCard
            preset={currentPreset}
            isCustom={selectedPreset === 'custom'}
            isLocal={isLocal}
            editEndpoint={editEndpoint}
            setEditEndpoint={setEditEndpoint}
            editKey={editKey}
            vaultKeyId={vaultKeyId}
            editModel={editModel}
            setEditModel={setEditModel}
            onSave={onSave}
            onClear={clearProvider}
            onSaveKey={(id, val) => vault.setKey(id, val)}
          />
        )}
      </div>
    </div>
  );
}

function CurrencyPicker({ selected, onChange }: { selected: string[]; onChange: (codes: string[]) => void }) {
  const groups = new Map<string, typeof AVAILABLE_CURRENCIES>();
  for (const c of AVAILABLE_CURRENCIES) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = (c as any).group || 'Other';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(c);
  }

  const toggle = (code: string) => {
    if (selected.includes(code)) {
      if (selected.length === 1) return;
      onChange(selected.filter(c => c !== code));
    } else {
      onChange([...selected, code]);
    }
  };

  return (
    <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-3">
      <label className="text-base font-bold text-[var(--color-muted)] block">Display Currencies</label>
      <div className="flex flex-wrap gap-1">
        {selected.map(code => (
          <span key={code} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--color-accent)]/20 text-[var(--color-accent)] text-sm font-mono">
            {code}
            {selected.length > 1 && (
              <button onClick={() => toggle(code)} className="hover:text-[var(--color-error)] cursor-pointer text-xs">&times;</button>
            )}
          </span>
        ))}
      </div>
      <div className="space-y-3">
          {[...groups.entries()].map(([group, currencies]) => (
            <div key={group}>
              <div className="text-xs font-bold text-[var(--color-muted)] uppercase mb-1">{group}</div>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-x-4 gap-y-0.5">
                {currencies.map(c => (
                  <label key={c.code} className="flex items-center gap-2 text-sm cursor-pointer py-0.5 hover:text-[var(--color-foreground)]">
                    <input
                      type="checkbox"
                      checked={selected.includes(c.code)}
                      onChange={() => toggle(c.code)}
                      className="accent-[var(--color-accent)]"
                    />
                    <span className="font-mono text-xs w-8">{c.code}</span>
                    <span className="text-[var(--color-muted)]">{c.label}</span>
                  </label>
                ))}
              </div>
            </div>
          ))}
      </div>
    </div>
  );
}
