/**
 * Settings → AI assistant section: Ollama status/endpoint, hardware profile with tier
 * recommendation, Ask and Statements model pickers, context size, SQL-tool opt-in and privacy badge.
 * Probes degrade gracefully; the UI never issues SQL.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hardwareProfile, llmListModels, llmLoadedModels, llmStatus } from "../llm-bridge";
import {
  DEFAULT_AI_SETTINGS,
  loadAiSettings,
  saveAiSettings,
  validateAiSettings,
  type AiSettings,
} from "../ai-settings";
import {
  Button,
  Card,
  Checkbox,
  Field,
  InlineAlert,
  Select,
  Skeleton,
  TextInput,
  Toast,
} from "../components";
import {
  isToolCapableLocalModel,
  recommendModel,
  type HardwareProfile,
  type LlmModelInfo,
  type LoadedModel,
  type OllamaStatus,
} from "../core";
import { OcrModelsSection } from "./OcrModelsSection";

const GIB = 2 ** 30;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStatus(v: unknown): v is OllamaStatus {
  return isObject(v) && typeof v.reachable === "boolean";
}

function isHardware(v: unknown): v is HardwareProfile {
  return (
    isObject(v) &&
    typeof v.cpuModel === "string" &&
    typeof v.logicalCores === "number" &&
    typeof v.totalRamBytes === "number" &&
    Array.isArray(v.gpus)
  );
}

function isModelInfo(v: unknown): v is LlmModelInfo {
  return (
    isObject(v) &&
    typeof v.name === "string" &&
    Array.isArray(v.capabilities) &&
    typeof v.remote === "boolean" &&
    typeof v.sizeBytes === "number"
  );
}

function errText(e: unknown): string {
  if (isObject(e) && typeof e.message === "string" && e.message !== "") return e.message;
  if (e instanceof Error) return e.message;
  return typeof e === "string" && e !== "" ? e : "unexpected error";
}

function hostPort(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
}

function gib(bytes: number, digits = 1): string {
  return `${(bytes / GIB).toFixed(digits)} GiB`;
}

export function AiSettingsSection() {
  const [settings, setSettings] = useState<AiSettings>(DEFAULT_AI_SETTINGS);
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<OllamaStatus | null>(null);
  const [probedUrl, setProbedUrl] = useState(DEFAULT_AI_SETTINGS.baseUrl);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [hardware, setHardware] = useState<HardwareProfile | null>(null);
  const [hardwareError, setHardwareError] = useState<string | null>(null);
  const [models, setModels] = useState<LlmModelInfo[]>([]);
  const [loadedModels, setLoadedModels] = useState<LoadedModel[]>([]);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [loadedError, setLoadedError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [ocrOpen, setOcrOpen] = useState(false);
  const probeSeq = useRef(0);

  const probe = useCallback(async (baseUrl: string) => {
    const seq = ++probeSeq.current;
    setProbing(true);
    setProbedUrl(baseUrl);
    const [st, hw] = await Promise.allSettled([llmStatus(baseUrl), hardwareProfile()]);
    if (seq !== probeSeq.current) return;

    if (hw.status === "fulfilled" && isHardware(hw.value)) {
      setHardware(hw.value);
      setHardwareError(null);
    } else {
      setHardware(null);
      setHardwareError(hw.status === "rejected" ? errText(hw.reason) : "no data returned");
    }

    let reachable = false;
    if (st.status === "fulfilled" && isStatus(st.value)) {
      setStatus(st.value);
      setStatusError(st.value.error);
      reachable = st.value.reachable;
    } else {
      setStatus(null);
      setStatusError(st.status === "rejected" ? errText(st.reason) : null);
    }

    setModels([]);
    setLoadedModels([]);
    setModelsError(null);
    setLoadedError(null);
    if (reachable) {
      const [ms, ls] = await Promise.allSettled([llmListModels(baseUrl), llmLoadedModels(baseUrl)]);
      if (seq !== probeSeq.current) return;
      if (ms.status === "fulfilled" && Array.isArray(ms.value)) {
        setModels(ms.value.filter(isModelInfo));
      } else {
        setModelsError(ms.status === "rejected" ? errText(ms.reason) : "no model list returned");
      }
      if (ls.status === "fulfilled" && Array.isArray(ls.value)) {
        setLoadedModels(
          ls.value.filter(
            (l): l is LoadedModel =>
              isObject(l) && typeof l.name === "string" && typeof l.sizeBytes === "number",
          ),
        );
      } else {
        setLoadedError(
          ls.status === "rejected" ? errText(ls.reason) : "no loaded-model list returned",
        );
      }
    }
    setProbing(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const seqRef = probeSeq;
    void (async () => {
      let s = DEFAULT_AI_SETTINGS;
      try {
        const r = await loadAiSettings();
        if (isObject(r) && typeof r.baseUrl === "string") s = { ...DEFAULT_AI_SETTINGS, ...r };
      } catch {
        // fall back to defaults
      }
      if (cancelled) return;
      setSettings(s);
      setLoaded(true);
      await probe(s.baseUrl);
    })();
    return () => {
      cancelled = true;
      seqRef.current++;
    };
  }, [probe]);

  const validation = useMemo(() => validateAiSettings(settings), [settings]);
  const toolModels = useMemo(() => models.filter(isToolCapableLocalModel), [models]);
  const recommendation = useMemo(
    () => (hardware ? recommendModel(hardware, models, loadedModels) : null),
    [hardware, models, loadedModels],
  );

  const selectedModel =
    settings.primaryModel ?? (recommendation ? recommendation.installedChoice : null);
  const localModels = useMemo(() => models.filter((m) => !m.remote), [models]);
  const statementsModel = settings.statementsModel ?? null;
  const statementsInfo =
    statementsModel === null ? null : (localModels.find((m) => m.name === statementsModel) ?? null);
  const statementsLacksVision =
    statementsInfo !== null && !statementsInfo.capabilities.includes("vision");
  const clarifyModel = settings.clarifyModel ?? null;
  const clarifyChoices = useMemo(
    () =>
      localModels
        .filter(
          (m) => !(m.capabilities.includes("embedding") && !m.capabilities.includes("completion")),
        )
        .sort((a, b) => a.sizeBytes - b.sizeBytes),
    [localModels],
  );
  const reachable = status?.reachable === true;
  const clarifyMissing =
    clarifyModel !== null &&
    reachable &&
    !probing &&
    modelsError === null &&
    !clarifyChoices.some((m) => m.name === clarifyModel);
  const localOnly = status?.localOnly ?? "unknown";
  const firstCandidate = recommendation?.candidates[0] ?? "qwen3.5:9b";

  async function handleSave() {
    setSaveMessage(null);
    setSaveError(null);
    setSaving(true);
    try {
      await saveAiSettings({
        ...settings,
        primaryModel: selectedModel,
        statementsModel,
        clarifyModel,
      });
      setSettings((s) => ({ ...s, primaryModel: selectedModel, statementsModel, clarifyModel }));
      setSaveMessage("AI settings saved.");
    } catch (e) {
      setSaveError(errText(e));
    } finally {
      setSaving(false);
    }
  }

  function handleRefresh() {
    void probe(validation.ok ? settings.baseUrl : probedUrl);
  }

  const gpu = hardware?.primaryGpu ?? null;

  return (
    <Card title="AI assistant">
      <div className="ai-settings">
        {!loaded ? (
          <p className="ai-note" role="status">
            <Skeleton size="md" /> Loading AI settings…
          </p>
        ) : reachable ? (
          <p>
            Ollama {status?.version ?? "(unknown version)"} at <code>{probedUrl}</code>
          </p>
        ) : (
          <div className="ai-settings">
            <p>
              Ollama not detected at <code>{probedUrl}</code>
            </p>
            {statusError !== null && (
              <p className="ai-note" role="alert">
                {statusError}
              </p>
            )}
            <p className="ai-note">
              Install Ollama from ollama.com/download, start it, then press Refresh.
            </p>
          </div>
        )}
        <div className="ai-actions">
          <Button disabled={probing || !loaded} onClick={handleRefresh}>
            {probing ? "Checking…" : "Refresh"}
          </Button>
        </div>

        <Field
          label="Ollama endpoint"
          error={!validation.ok ? validation.errors.join("; ") : undefined}
        >
          <TextInput
            type="text"
            value={settings.baseUrl}
            onChange={(e) => {
              const baseUrl = e.currentTarget.value;
              setSettings((s) => ({ ...s, baseUrl }));
            }}
          />
        </Field>

        <h3 className="ai-subheading">Hardware</h3>
        {hardware === null ? (
          <p className="ai-note">
            Hardware details unavailable{hardwareError !== null ? `: ${hardwareError}` : ""}
          </p>
        ) : (
          <div className="ai-settings">
            <p>CPU: {hardware.cpuModel}</p>
            <p>Logical cores: {hardware.logicalCores}</p>
            <p>RAM: {gib(hardware.totalRamBytes)}</p>
            <p>
              {gpu === null
                ? "No dedicated GPU detected"
                : `GPU: ${gpu.name} — VRAM: ${gpu.vramBytes === null ? "unknown" : gib(gpu.vramBytes)}`}
            </p>
            {recommendation !== null && (
              <div className="ai-settings">
                <p>Hardware tier: {recommendation.tier}</p>
                <p>
                  Recommended: {recommendation.installedChoice ?? firstCandidate} —{" "}
                  {recommendation.reason}
                </p>
                {recommendation.warnings.length > 0 && (
                  <ul className="ai-warnings">
                    {recommendation.warnings.map((w) => (
                      <li key={w} className="ai-note">
                        {w}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        <h3 className="ai-subheading">Model</h3>
        {modelsError !== null && <InlineAlert tone="error">{modelsError}</InlineAlert>}
        {loadedError !== null && (
          <p className="ai-note" role="alert">
            Loaded-model details unavailable: {loadedError}
          </p>
        )}
        {toolModels.length === 0 ? (
          <p className="ai-note">
            {`No tool-capable local model installed. Run \`ollama pull ${firstCandidate}\`.`}
          </p>
        ) : (
          <Field
            label="Ask model"
            hint="Answers questions on the Ask page. A smaller tool-capable model keeps answers fast."
          >
            <Select
              value={selectedModel ?? ""}
              onChange={(e) => {
                const v = e.currentTarget.value;
                setSettings((s) => ({ ...s, primaryModel: v === "" ? null : v }));
              }}
            >
              {selectedModel === null && <option value="">(none)</option>}
              {toolModels.map((m) => {
                const detail = [m.parameterSize, m.quantization].filter(Boolean).join(", ");
                const rec =
                  settings.primaryModel === null && m.name === recommendation?.installedChoice
                    ? " (recommended)"
                    : "";
                return (
                  <option key={m.name} value={m.name}>
                    {m.name}
                    {detail !== "" ? ` — ${detail}` : ""}
                    {rec}
                  </option>
                );
              })}
            </Select>
          </Field>
        )}

        <Field
          label="Statements model"
          hint="Reads PDF statements, including scanned pages. Choose a vision model for image-only statements."
        >
          <Select
            value={statementsModel ?? ""}
            onChange={(e) => {
              const v = e.currentTarget.value;
              setSettings((s) => ({ ...s, statementsModel: v === "" ? null : v }));
            }}
          >
            <option value="">Same as Ask model</option>
            {localModels.map((m) => (
              <option key={m.name} value={m.name}>
                {m.name}
                {m.capabilities.includes("vision") ? " · vision" : ""}
              </option>
            ))}
          </Select>
        </Field>
        {statementsLacksVision && (
          <p className="ai-note ai-warning" role="status">
            This model cannot read image-only pages. Scanned statements need a vision model.
          </p>
        )}

        <Field
          label="Clarify model"
          hint="A small, fast model that tidies up unclear questions before the Ask model answers. Off skips this step."
        >
          <Select
            value={clarifyModel ?? ""}
            onChange={(e) => {
              const v = e.currentTarget.value;
              setSettings((s) => ({ ...s, clarifyModel: v === "" ? null : v }));
            }}
          >
            <option value="">Off</option>
            {clarifyModel !== null && !clarifyChoices.some((m) => m.name === clarifyModel) && (
              <option value={clarifyModel}>
                {clarifyMissing ? `${clarifyModel} (not installed)` : clarifyModel}
              </option>
            )}
            {clarifyChoices.map((m) => (
              <option key={m.name} value={m.name}>
                {`${m.name} — ${gib(m.sizeBytes)}`}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Context size">
          <TextInput
            type="number"
            inputMode="numeric"
            min={4096}
            max={65536}
            step={1024}
            value={Number.isNaN(settings.numCtx) ? "" : settings.numCtx}
            onChange={(e) => {
              const numCtx = e.currentTarget.valueAsNumber;
              setSettings((s) => ({ ...s, numCtx }));
            }}
          />
        </Field>
        {recommendation !== null && (
          <p className="ai-note">Recommended for this hardware: {recommendation.numCtx}</p>
        )}

        <Checkbox
          label="Allow the assistant to run read-only SQL"
          checked={settings.sqlToolEnabled}
          onChange={(e) => {
            const sqlToolEnabled = e.currentTarget.checked;
            setSettings((s) => ({ ...s, sqlToolEnabled }));
          }}
        />
        <p className="ai-note">
          Off by default. Queries can only read the assistant views; results are shown with the SQL.
        </p>

        <p>
          {`Local model · Ask · ${selectedModel ?? "none"} · Statements · ${statementsModel ?? "same as Ask"} · ${hostPort(settings.baseUrl)} · local-only mode: ${localOnly}`}
        </p>
        {localOnly !== "on" && (
          <p className="ai-note">
            To block Ollama cloud models, set OLLAMA_NO_CLOUD=1 for the Ollama service and restart
            it.
          </p>
        )}

        <div className="ai-actions">
          <Button
            variant="primary"
            disabled={!validation.ok || saving || !loaded}
            onClick={() => void handleSave()}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
        <Toast message={saveMessage} onDismiss={() => setSaveMessage(null)} />
        {saveError !== null && (
          <InlineAlert tone="error" onDismiss={() => setSaveError(null)}>
            {saveError}
          </InlineAlert>
        )}

        <details className="ocr-models-details" onToggle={(e) => setOcrOpen(e.currentTarget.open)}>
          <summary className="ai-subheading">Statement OCR</summary>
          {ocrOpen && <OcrModelsSection />}
        </details>
      </div>
    </Card>
  );
}
