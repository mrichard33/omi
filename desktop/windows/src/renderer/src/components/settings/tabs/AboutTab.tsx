// About settings tab. Mac reference: SettingsContentView+Controls.swift (About +
// Software Updates).
//
// Windows machinery used:
//  - window.omi.getAppVersion — Electron app name + version.
//  - External links via <a target="_blank"> (main routes http/https to the OS
//    browser through setWindowOpenHandler → shell.openExternal).
//  - Release notes via the existing whatsNewOpenNotes IPC (GitHub releases).
//  - Software updates: window.omi.checkForUpdates (electron-updater; inert in
//    unpackaged dev → "unsupported") and the staged-update restart affordance
//    (getPendingUpdate + onUpdateReady + quitApp), relocated here from General.
//
// Privacy Policy is intentionally not a link here: Omi's privacy content lives in
// the dedicated Privacy tab, and there is no confirmed standalone public URL to
// link without guessing.
import { useEffect, useRef, useState } from 'react'
import {
  Info,
  Globe,
  LifeBuoy,
  FileText,
  Newspaper,
  RefreshCw,
  Download,
  ExternalLink,
  ChevronRight
} from 'lucide-react'
import type { UpdateCheckResult } from '../../../../../shared/types'
import { describeUpdateInstall } from '../../../../../shared/updateInstall'
import { SettingRow } from '../SettingRow'

type Link = { label: string; icon: typeof Globe } & ({ href: string } | { onClick: () => void })

const LINKS: Link[] = [
  { label: 'Visit website', icon: Globe, href: 'https://omi.me' },
  { label: 'Help center', icon: LifeBuoy, href: 'https://help.omi.me' },
  { label: 'Terms of service', icon: FileText, href: 'https://omi.me/terms' },
  { label: 'Release notes', icon: Newspaper, onClick: () => window.omi?.whatsNewOpenNotes?.() }
]

function checkResultMessage(r: UpdateCheckResult): string {
  switch (r.status) {
    case 'unsupported':
      return `Updates install automatically. You're on version ${r.version ?? 'this build'}.`
    case 'up-to-date':
      return `You're on the latest version (${r.version ?? 'current'}).`
    case 'update-available':
      return `Update available${r.version ? ` (version ${r.version})` : ''} — downloading in the background. Omi will offer to restart once it's ready.`
    case 'error':
      return `Couldn't check for updates${r.message ? `: ${r.message}` : '.'}`
    default:
      return ''
  }
}

export function AboutTab(): React.JSX.Element {
  const [version, setVersion] = useState<string | null>(null)
  const [name, setName] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkMsg, setCheckMsg] = useState<string | null>(null)
  // Bumped whenever a staged update supersedes in-flight results, so a late
  // getPendingUpdate or check reply cannot overwrite newer state.
  const revision = useRef(0)

  // A staged update makes any check result moot ("downloading…" is stale).
  const stage = (version: string): void => {
    revision.current++
    setChecking(false)
    setCheckMsg(null)
    setPending(version)
  }

  useEffect(() => {
    void window.omi?.getAppVersion?.().then((v) => {
      if (!v) return
      setVersion(v.version)
      setName(v.name)
    })
    // The one-shot update:ready event usually fires while Settings is unmounted —
    // query the staged update on mount, and also subscribe for the live case.
    const requested = revision.current
    void window.omi
      ?.getPendingUpdate?.()
      .then((p) => {
        if (requested === revision.current && p?.version) stage(p.version)
      })
      .catch(() => {})
    return window.omi?.onUpdateReady?.((info) => stage(info.version))
  }, [])

  const checkForUpdates = async (): Promise<void> => {
    const requested = revision.current
    setChecking(true)
    setCheckMsg(null)
    try {
      const res = await window.omi?.checkForUpdates?.()
      // Only report the result here. `update-available` means a newer version
      // exists in the feed, NOT that it is downloaded — promoting it to the
      // "Update ready / Restart to update" affordance made the button quit the
      // app with nothing staged, so it reopened on the same version (#10509).
      // The staged state comes from main alone (getPendingUpdate/onUpdateReady).
      if (requested === revision.current && res) setCheckMsg(checkResultMessage(res))
    } finally {
      if (requested === revision.current) setChecking(false)
    }
  }

  // Install the staged update and relaunch on the new version. Quitting alone
  // relies on install-on-quit, which never brings the app back up. Main owns the
  // decision (shared/updateInstall.ts) and every refusal has its own sentence: a
  // recording in progress keeps the app UP and lets the installer run on the next
  // quit, which is NOT the same as nothing being staged.
  const restartToUpdate = async (): Promise<void> => {
    const outcome = await window.omi?.installUpdateNow?.().catch(() => 'not-staged' as const)
    if (outcome === 'installing') return
    if (outcome === 'not-staged') setPending(null)
    setCheckMsg(describeUpdateInstall(outcome ?? 'not-staged'))
  }

  return (
    <>
      <SettingRow
        icon={Info}
        title="Omi for Windows"
        subtitle={
          version
            ? `Version ${version}${name && name.toLowerCase() !== 'omi' ? ` · ${name}` : ''}`
            : 'Loading version…'
        }
        keywords="about version build app info omi"
      />

      <SettingRow
        icon={Globe}
        title="Links"
        subtitle="Learn more about Omi, get help, and read the terms."
        keywords="website help support terms release notes links docs"
      >
        <div className="divide-y divide-white/[0.06] overflow-hidden rounded-xl border border-white/10 bg-white/[0.02]">
          {LINKS.map((l) => {
            const Icon = l.icon
            const isExternal = 'href' in l
            const className =
              'flex w-full items-center gap-3 px-4 py-3 text-sm text-white/85 transition-colors hover:bg-white/[0.05]'
            const inner = (
              <>
                <Icon className="h-4 w-4 shrink-0 text-white/55" strokeWidth={1.75} />
                <span className="flex-1 text-left">{l.label}</span>
                {isExternal ? (
                  <ExternalLink className="h-4 w-4 shrink-0 text-white/35" strokeWidth={1.75} />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0 text-white/35" strokeWidth={1.75} />
                )}
              </>
            )
            return isExternal ? (
              <a key={l.label} href={l.href} target="_blank" rel="noreferrer" className={className}>
                {inner}
              </a>
            ) : (
              <button key={l.label} type="button" onClick={l.onClick} className={className}>
                {inner}
              </button>
            )
          })}
        </div>
      </SettingRow>

      <SettingRow
        icon={RefreshCw}
        title="Software updates"
        subtitle="Omi updates itself in the background and installs the next time you restart."
        keywords="update upgrade version check for updates release"
        note={checkMsg && <p className="text-xs text-white/60">{checkMsg}</p>}
        control={
          <button
            type="button"
            onClick={() => void checkForUpdates()}
            disabled={checking}
            className="rounded-md border border-white/15 px-3 py-1.5 text-xs text-white transition-colors hover:bg-white/10 disabled:opacity-40"
          >
            {checking ? 'Checking…' : 'Check for updates'}
          </button>
        }
      />

      {pending && (
        <SettingRow
          icon={Download}
          dot="on"
          title="Update ready"
          subtitle={`Version ${pending} is ready. Restart Omi to apply it.`}
          keywords="update upgrade restart version release ready"
          control={
            <button
              type="button"
              onClick={() => void restartToUpdate()}
              className="rounded-md bg-white px-3 py-1.5 text-xs font-medium text-black transition-opacity hover:opacity-90"
            >
              Restart to update
            </button>
          }
        />
      )}
    </>
  )
}
