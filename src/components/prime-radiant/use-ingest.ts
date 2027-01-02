"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { useT } from "@/lib/i18n";
import { useTokensByRun } from "../PrimeRadiantUsage";
import {
  API, PrimeRadiantError, errorText, formatTokens, jsonInit, prJson, useStableT,
  type DeadLetter, type FileStatus, type IngestJob, type IngestPreview,
} from "../prime-radiant-ui";

/** What a drop may carry: the extensions the extractor reads, 9 MiB each (the route's cap). */
export const DROP_EXTENSIONS = [".txt", ".md", ".pdf", ".docx", ".odt", ".rtf"];
const DROP_MAX_BYTES = 9 * 1024 * 1024;
export const MAX_FOLDERS = 20;
const MAX_FILE_LINES = 50;
/** Above this many documents, Start asks before it spends the owner's allowance. */
export const CONFIRM_ABOVE = 500;
/** The pause after the folder list changes before it is counted again. */
const PREVIEW_DELAY_MS = 300;

/** The preview of the folders in the list, for that exact list. */
interface PreviewState {
  key: string;
  data: IngestPreview | null;
  error: string | null;
}

/** Why the client refuses a dropped file before sending it, or null. */
function dropRefusal(file: { name: string; size: number }): "Type" | "Size" | "Empty" | null {
  const lower = file.name.toLowerCase();
  if (!DROP_EXTENSIONS.some((ext) => lower.endsWith(ext))) return "Type";
  if (file.size > DROP_MAX_BYTES) return "Size";
  if (file.size === 0) return "Empty";
  return null;
}

export interface FileLine {
  seq: number;
  label: string;
  status: FileStatus;
  reason?: string;
}

/**
 * Documents on their way into the vault: the folders chosen and what they
 * hold, the files dropped, the one job that runs and the ones before it. One
 * job runs at a time; its progress streams over SSE, it can be stopped, and
 * whatever still failed after the job's own retry round is its dead-letter
 * list, which one button tries again.
 */
export function useIngest(onChanged: () => void) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [folders, setFolders] = useState<string[]>([]);
  const [jobs, setJobs] = useState<IngestJob[]>([]);
  const [running, setRunning] = useState<IngestJob | null>(null);
  const [lines, setLines] = useState<FileLine[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [openJob, setOpenJob] = useState<string | null>(null);
  const [deadLetter, setDeadLetter] = useState<DeadLetter[] | null>(null);
  const deadLetterAsk = useRef(0);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  /** The list of jobs has answered, so "nothing yet" is true and not only unread. */
  const [read, setRead] = useState(false);
  /** The folder list Start is asking about (the question lapses when the list changes). */
  const [confirmFor, setConfirmFor] = useState<string | null>(null);
  const streamRef = useRef<EventSource | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** The job being followed, kept while the window is minimized. */
  const followedRef = useRef<string | null>(null);
  const offScreen = useOffScreen();
  const offScreenRef = useRef(offScreen);

  const loadJobs = useCallback(async () => {
    try {
      const answer = await prJson<{ running: string | null; jobs: IngestJob[] }>(`${API}/ingest`);
      setJobs(answer.jobs ?? []);
    } catch (err) {
      setError(errorText(err, stableT));
    }
  }, [stableT]);

  const detach = useCallback(() => {
    streamRef.current?.close();
    streamRef.current = null;
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  }, []);

  const finished = useCallback((job: IngestJob) => {
    detach();
    followedRef.current = null;
    setRunning(null);
    setJobs((list) => [job, ...list.filter((j) => j.id !== job.id)]);
    onChanged();
    void loadJobs();
  }, [detach, onChanged, loadJobs]);

  const startPolling = useCallback((id: string) => {
    if (pollRef.current) return;
    const timer = setInterval(() => {
      prJson<{ job: IngestJob }>(`${API}/ingest/${encodeURIComponent(id)}`)
        .then(({ job }) => {
          // Asked before following stopped: the answer is old by now.
          if (pollRef.current !== timer) return;
          if (job.status === "running") setRunning(job);
          else finished(job);
        })
        .catch((err) => {
          // The box no longer has the job (its state was wiped): nothing will
          // ever settle it, so stop asking and show the list as it is. Any
          // other failure is a box still coming back — keep polling.
          if (pollRef.current === timer && err instanceof PrimeRadiantError && err.status === 404) {
            detach();
            setRunning(null);
            void loadJobs();
          }
        });
    }, 2000);
    pollRef.current = timer;
  }, [finished, detach, loadJobs]);

  /** Follow a job: SSE where the browser has it, a 2 s read of the job otherwise. */
  const follow = useCallback((job: IngestJob) => {
    detach();
    setRunning(job);
    // The stream tells again what it told before: kept, each line would be there twice.
    setLines([]);
    followedRef.current = job.id;
    if (job.status !== "running") {
      finished(job);
      return;
    }
    // An answer that came after the window was minimized: followed once it is back.
    if (offScreenRef.current) return;
    if (typeof EventSource !== "undefined") {
      const es = new EventSource(`${API}/ingest/${encodeURIComponent(job.id)}/events`);
      streamRef.current = es;
      es.addEventListener("job", (e) => {
        try { setRunning(JSON.parse((e as MessageEvent).data) as IngestJob); } catch { /* a malformed frame changes nothing */ }
      });
      es.addEventListener("file", (e) => {
        try {
          const line = JSON.parse((e as MessageEvent).data) as FileLine;
          setLines((prev) => [line, ...prev].slice(0, MAX_FILE_LINES));
        } catch { /* ignore */ }
      });
      es.addEventListener("end", (e) => {
        try { finished(JSON.parse((e as MessageEvent).data) as IngestJob); } catch { finished(job); }
      });
      es.onerror = () => {
        // The stream dropped (a restart, a proxy): fall back to reading the job.
        es.close();
        if (streamRef.current === es) streamRef.current = null;
        startPolling(job.id);
      };
      return;
    }
    startPolling(job.id);
  }, [detach, finished, startPolling]);

  useEffect(() => {
    offScreenRef.current = offScreen;
    if (offScreen) return;
    let alive = true;
    // Back from minimized: the job may have ended meanwhile.
    const before = followedRef.current;
    prJson<{ running: string | null; jobs: IngestJob[] }>(`${API}/ingest`)
      .then((answer) => {
        if (!alive) return;
        setRead(true);
        setJobs(answer.jobs ?? []);
        const id = answer.running ?? before;
        const job = id ? answer.jobs.find((j) => j.id === id) : undefined;
        if (job) follow(job);
        else if (before) {
          followedRef.current = null;
          setRunning(null);
        }
      })
      .catch((err) => {
        if (!alive) return;
        setError(errorText(err, stableT));
        // The job is still shown as running: ask for it until the box answers.
        if (before) startPolling(before);
      });
    return () => {
      alive = false;
      detach();
    };
  }, [follow, detach, startPolling, stableT, offScreen]);

  // Count what the chosen folders would read, again whenever the list changes.
  const folderKey = JSON.stringify(folders);
  useEffect(() => {
    const list = JSON.parse(folderKey) as string[];
    if (list.length === 0) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      prJson<{ preview: IngestPreview }>(`${API}/ingest/preview`, { ...jsonInit("POST", { folders: list }), signal: ctl.signal })
        .then(({ preview: data }) => setPreview({ key: folderKey, data, error: null }))
        .catch((err) => {
          if ((err as Error)?.name === "AbortError") return;
          setPreview({ key: folderKey, data: null, error: errorText(err, stableT) });
        });
    }, PREVIEW_DELAY_MS);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [folderKey, stableT]);
  // A preview counts only for the list it was made for.
  const current = folders.length > 0 && preview && preview.key === folderKey ? preview : null;
  const counting = folders.length > 0 && !current;
  const confirming = confirmFor === folderKey;

  const start = async (body: unknown, label: string) => {
    setBusy(label);
    setError(null);
    try {
      const { job } = await prJson<{ job: IngestJob }>(`${API}/ingest`, jsonInit("POST", body));
      follow(job);
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    if (!running) return;
    setBusy("stop");
    setError(null);
    try {
      await prJson(`${API}/ingest/${encodeURIComponent(running.id)}`, { method: "DELETE" });
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  const retry = async (id: string) => {
    setBusy(`retry-${id}`);
    setError(null);
    try {
      const { job } = await prJson<{ job: IngestJob }>(`${API}/ingest/${encodeURIComponent(id)}/retry`, jsonInit("POST", {}));
      setOpenJob(null);
      follow(job);
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  const showDeadLetter = async (id: string) => {
    // Another list opened (or this one shut) meanwhile: this answer is not its.
    const asked = ++deadLetterAsk.current;
    if (openJob === id) {
      setOpenJob(null);
      return;
    }
    setOpenJob(id);
    setDeadLetter(null);
    try {
      const answer = await prJson<{ deadLetter: DeadLetter[] }>(`${API}/ingest/${encodeURIComponent(id)}`);
      if (asked === deadLetterAsk.current) setDeadLetter(answer.deadLetter ?? []);
    } catch (err) {
      if (asked !== deadLetterAsk.current) return;
      // Shut again: an open list that never fills looks as if it still loads.
      setOpenJob(null);
      setError(errorText(err, t));
    }
  };

  /** Each file on its own upload; the first answer names the batch the rest join. */
  const uploadFiles = async (files: File[]) => {
    if (files.length === 0 || busy || running) return;
    setError(null);
    setUploadNote(null);
    const accepted: File[] = [];
    const refused: string[] = [];
    for (const f of files) {
      const why = dropRefusal(f);
      if (why) refused.push(t(`primeRadiant.ingest.refused${why}`, { name: f.name }));
      else accepted.push(f);
    }
    if (refused.length > 0) setUploadNote(refused.join(" "));
    if (accepted.length === 0) return;
    setBusy("upload");
    let batch: string | null = null;
    try {
      for (const [i, file] of accepted.entries()) {
        setUploadNote(t("primeRadiant.ingest.uploading", { done: i, total: accepted.length }));
        const q = new URLSearchParams({ name: file.name });
        if (batch) q.set("batch", batch);
        const answer = await prJson<{ batch: string }>(`${API}/ingest/upload?${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: file,
        });
        batch = answer.batch;
      }
      setUploadNote(refused.length > 0 ? refused.join(" ") : null);
      const { job } = await prJson<{ job: IngestJob }>(`${API}/ingest`, jsonInit("POST", { upload: batch }));
      follow(job);
    } catch (err) {
      // "Uploading 1 of 3" is over too.
      setUploadNote(refused.length > 0 ? refused.join(" ") : null);
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  /** Start, after asking when the folders hold many documents (or could not be counted). */
  const startFolders = () => {
    const documents = current?.data?.documents;
    if (!confirming && (documents === undefined || documents > CONFIRM_ABOVE)) {
      setConfirmFor(folderKey);
      return;
    }
    setConfirmFor(null);
    void start({ folders }, "folders");
  };

  // Tokens per job: read again as the list changes, and every 5 s while a job runs.
  const tokensByRun = useTokensByRun(jobs, running ? 5000 : 0);
  const tokens = (id: string) => {
    const n = tokensByRun?.get(id) ?? 0;
    return n > 0 ? t("primeRadiant.tokens", { n: formatTokens(n, locale) }) : null;
  };
  return {
    folders, setFolders, jobs, running, lines, busy, error, uploadNote, openJob, deadLetter, counting, preview: current, confirming, read,
    cancelConfirm: () => setConfirmFor(null), startFolders, stop, retry, showDeadLetter, uploadFiles, tokens,
  };
}
export type Ingest = ReturnType<typeof useIngest>;
