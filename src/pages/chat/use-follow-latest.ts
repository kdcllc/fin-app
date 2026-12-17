/**
 * Keeps a scrolling transcript on its newest text while the reader is at the bottom. A reader who
 * scrolled up is never moved; `away` then says to offer `Jump to latest`.
 */
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Pixels from the bottom that still count as "at the bottom". */
const NEAR_BOTTOM = 48;

export interface FollowLatest {
  /** True while the reader is away from the newest text. */
  away: boolean;
  onScroll: () => void;
  /** Scroll to the newest text and follow it again. */
  jump: () => void;
}

/**
 * `contentKey` changes whenever the transcript grows. `resetKey` changes when the reader opens
 * another chat and `resumeKey` when they send a question: both bring the end into view.
 * `startAtTop` keeps a welcome (no messages yet) at its top instead.
 */
export function useFollowLatest(
  ref: RefObject<HTMLDivElement | null>,
  contentKey: string,
  resetKey: string,
  resumeKey: number,
  startAtTop: boolean,
): FollowLatest {
  const followRef = useRef(true);
  const viewKey = `${resetKey}|${resumeKey}`;
  // Tied to the view, so a new view never starts out "away".
  const [awayState, setAwayState] = useState({ key: viewKey, away: false });
  const away = awayState.key === viewKey && awayState.away;
  const setAway = useCallback(
    (value: boolean) => setAwayState({ key: viewKey, away: value }),
    [viewKey],
  );

  const place = useCallback(() => {
    const el = ref.current;
    if (el !== null) el.scrollTop = startAtTop ? 0 : el.scrollHeight;
  }, [ref, startAtTop]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (el === null) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
    followRef.current = atBottom;
    setAway(!atBottom);
  }, [ref, setAway]);

  const jump = useCallback(() => {
    followRef.current = true;
    setAway(false);
    const el = ref.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [ref, setAway]);

  useLayoutEffect(() => {
    followRef.current = true;
    place();
  }, [resetKey, resumeKey, place]);

  useLayoutEffect(() => {
    if (followRef.current) {
      place();
      return;
    }
    const el = ref.current;
    if (el !== null) setAway(el.scrollHeight - el.scrollTop - el.clientHeight > NEAR_BOTTOM);
  }, [contentKey, place, ref, setAway]);

  return { away, onScroll, jump };
}
