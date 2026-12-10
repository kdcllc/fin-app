/**
 * Settings → AI assistant → Statement OCR: status of the OCR models, license notice and a
 * download button with per-model progress. The UI never issues SQL; all calls go through
 * `src/pdf-file.ts`.
 */
import { useEffect, useRef, useState } from "react";
import { downloadOcrModels, tauriPdfPort } from "../pdf-file";
import { Button, InlineAlert } from "../components";
import type { OcrModelStatus } from "../core";

export interface OcrModelsSectionProps {
  port?: { ocrStatus(): Promise<OcrModelStatus> };
  download?: typeof downloadOcrModels;
}

type Progress = Record<string, { received: number; total: number }>;

function errText(e: unknown): string {
  if (e instanceof Error && e.message !== "") return e.message;
  if (typeof e === "object" && e !== null && "message" in e) {
    const m = (e as { message: unknown }).message;
    if (typeof m === "string" && m !== "") return m;
  }
  return typeof e === "string" && e !== "" ? e : "unexpected error";
}

function isStatus(v: unknown): v is OcrModelStatus {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as OcrModelStatus).installed === "boolean" &&
    Array.isArray((v as OcrModelStatus).models)
  );
}

function mib(bytes: number): string {
  return `${(bytes / 2 ** 20).toFixed(1)} MiB`;
}

export function OcrModelsSection({
  port = tauriPdfPort,
  download = downloadOcrModels,
}: OcrModelsSectionProps) {
  const [status, setStatus] = useState<OcrModelStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress>({});
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const s = await port.ocrStatus();
        if (!mounted.current) return;
        if (!isStatus(s)) throw new Error("no status returned");
        setStatus(s);
        setStatusError(null);
      } catch (e) {
        if (!mounted.current) return;
        setStatus(null);
        setStatusError(errText(e));
      }
    })();
  }, [port]);

  async function handleDownload() {
    if (inFlight.current) return;
    inFlight.current = true;
    setDownloading(true);
    setError(null);
    setProgress({});
    try {
      const next = await download((p) => {
        if (!mounted.current) return;
        setProgress((cur) => ({ ...cur, [p.name]: { received: p.received, total: p.total } }));
      });
      if (!mounted.current) return;
      setStatus(next);
      setStatusError(null);
      setProgress({});
    } catch (e) {
      if (mounted.current) setError(errText(e));
    } finally {
      inFlight.current = false;
      if (mounted.current) setDownloading(false);
    }
  }

  const progressEntries = Object.entries(progress);

  return (
    <div className="ai-settings ocr-models">
      <p className="ai-note">
        OCR models are downloaded from the ocrs project on first use. They were trained partly on
        CC-BY-SA data; see THIRD_PARTY_NOTICES.md.
      </p>
      {statusError !== null && (
        <p className="ai-note" role="alert">
          OCR model status unavailable: {statusError}
        </p>
      )}
      {status !== null && (
        <div className="ai-settings">
          <p role="status">{status.installed ? "Installed" : "Not installed"}</p>
          <ul className="ocr-models__list">
            {status.models.map((m) => (
              <li key={m.name}>
                {m.name} — {mib(m.bytes)} — {m.present ? "present" : "missing"}
              </li>
            ))}
          </ul>
          <p className="ai-note">
            Folder: <code>{status.dir}</code>
          </p>
        </div>
      )}
      {progressEntries.length > 0 && (
        <ul className="ocr-models__progress" aria-label="Download progress">
          {progressEntries.map(([name, p]) => (
            <li key={name}>
              <label>
                {name}: {mib(p.received)} / {mib(p.total)}{" "}
                <progress
                  aria-label={`Download progress for ${name}`}
                  value={p.received}
                  max={p.total > 0 ? p.total : undefined}
                />
              </label>
            </li>
          ))}
        </ul>
      )}
      <p className="ui-visually-hidden" role="status">
        {downloading ? "Downloading OCR models…" : ""}
      </p>
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {status?.installed !== true && (
        <div className="ai-actions">
          <Button disabled={downloading} onClick={() => void handleDownload()}>
            {downloading ? "Downloading…" : "Download models"}
          </Button>
        </div>
      )}
    </div>
  );
}
