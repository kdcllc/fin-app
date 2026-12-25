/**
 * Settings -> Modules: install or remove each installable module for the open book. Remove only
 * hides the module (pages, cards, assistant tools); nothing is deleted, and installing it again
 * shows its data.
 */
import { useState } from "react";
import { Button, Card, InlineAlert } from "../../components";
import { installModule, setModuleInstalled, type Repositories } from "../../core";
import { useBookReadOnly } from "../../book-access";
import { BUILT_IN_MODULES } from "../../modules/built-in";
import { notifyModulesChanged, useInstalledModules } from "../../modules/use-installed-modules";
import type { AppModule, OpenPage } from "../../modules/types";

interface ModulesSectionProps {
  repos: Repositories | undefined;
  /** True when the book cannot be changed (shared book read-only or lock lost). */
  readOnly?: boolean;
  /** Opens a page of the app; the Settings button of an installed module uses it. */
  onOpenPage?: OpenPage;
  /** Re-checks which modules are installed in the rest of the app. */
  onModuleChanged?: () => void;
  /** Defaults to the built-in modules. */
  modules?: readonly AppModule[];
}

const READ_ONLY_REASON = "This book is read-only, so modules cannot be installed or removed.";

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function ModulesList({
  repos,
  readOnly,
  onOpenPage,
  onModuleChanged,
  modules,
}: Omit<ModulesSectionProps, "repos" | "modules"> & {
  repos: Repositories;
  modules: readonly AppModule[];
}) {
  const bookReadOnly = useBookReadOnly();
  const locked = readOnly === true || bookReadOnly;
  const { installedIds, needsUpdateIds } = useInstalledModules(repos, modules, locked);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  async function change(module: AppModule, name: string, installed: boolean) {
    setBusyId(module.id);
    setError(null);
    setStatus(null);
    try {
      if (installed) await installModule(repos, module.id);
      else await setModuleInstalled(repos.bookSettings, module.id, false);
      setConfirmId(null);
      // Reaches every mounted check once (this list's own, the shell's, Settings' own). A host
      // that needs its own hook must not pass a callback that calls this again.
      notifyModulesChanged();
      onModuleChanged?.();
      setStatus(installed ? `${name} installed.` : `${name} removed.`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId(null);
    }
  }

  const installable = modules.filter((m) => m.install !== undefined);

  return (
    <div className="modules-list">
      {locked && <p className="settings-note">{READ_ONLY_REASON}</p>}
      {installable.map((m) => {
        const install = m.install;
        if (install === undefined) return null;
        const installed = installedIds.has(m.id);
        const needsUpdate = needsUpdateIds.has(m.id);
        const busy = busyId === m.id;
        return (
          <Card key={m.id} title={install.name}>
            <div className="modules-row" data-module={m.id}>
              <p className="modules-description">{install.description}</p>
              <p className="modules-status" role="status">
                {needsUpdate ? "Needs an update" : installed ? "Installed" : "Not installed"}
              </p>
              {needsUpdate && (
                <p className="settings-note">
                  Needs an update — open this book with write access to update {install.name}.
                </p>
              )}
              {confirmId === m.id ? (
                <div className="modules-confirm" role="group" aria-label={`Remove ${install.name}`}>
                  <p>
                    Remove {install.name}? Its pages, cards and assistant tools are hidden. Nothing
                    is deleted; install it again to see its data.
                  </p>
                  <div className="settings-actions">
                    <Button
                      variant="danger"
                      disabled={busy || locked}
                      onClick={() => void change(m, install.name, false)}
                    >
                      Remove
                    </Button>
                    <Button disabled={busy} onClick={() => setConfirmId(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="settings-actions">
                  {installed &&
                    install.settingsPageId !== undefined &&
                    onOpenPage !== undefined && (
                      <Button
                        variant="secondary"
                        aria-label={`${install.name} settings`}
                        onClick={() => onOpenPage(install.settingsPageId as string)}
                      >
                        Settings
                      </Button>
                    )}
                  <Button
                    disabled={busy || locked}
                    onClick={() => {
                      if (installed) setConfirmId(m.id);
                      else void change(m, install.name, true);
                    }}
                  >
                    {installed ? "Remove" : "Install"}
                  </Button>
                </div>
              )}
            </div>
          </Card>
        );
      })}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
    </div>
  );
}

export function ModulesSection({
  repos,
  readOnly,
  onOpenPage,
  onModuleChanged,
  modules = BUILT_IN_MODULES,
}: ModulesSectionProps) {
  if (repos === undefined) {
    return <InlineAlert tone="info">Modules need an open book.</InlineAlert>;
  }
  return (
    <ModulesList
      repos={repos}
      readOnly={readOnly}
      onOpenPage={onOpenPage}
      onModuleChanged={onModuleChanged}
      modules={modules}
    />
  );
}
