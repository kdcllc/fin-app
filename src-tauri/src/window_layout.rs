//! Pure window-placement helpers: first-launch sizing and clamping a restored
//! window rect onto a connected monitor. All values are physical pixels.

pub(crate) const MIN_WIDTH: i64 = 900;
pub(crate) const MIN_HEIGHT: i64 = 600;
/// Minimum visible overlap (per axis) with a monitor for a rect to count as reachable.
const MIN_VISIBLE: i64 = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Rect {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

/// 80% of the monitor work area, at least 900x600, never larger than the work area.
pub(crate) fn first_launch_size(work_area: Rect) -> (i64, i64) {
    let w = (work_area.w * 8 / 10).max(MIN_WIDTH).min(work_area.w);
    let h = (work_area.h * 8 / 10).max(MIN_HEIGHT).min(work_area.h);
    (w, h)
}

/// First-launch rect: `first_launch_size`, centered in the work area. Computed here rather than
/// via `Window::center()`, which reads the window's current size and so centers the *old* size
/// when called right after an (asynchronous, on X11) `set_size`.
pub(crate) fn first_launch_rect(work_area: Rect) -> Rect {
    let (w, h) = first_launch_size(work_area);
    Rect {
        x: work_area.x + (work_area.w - w) / 2,
        y: work_area.y + (work_area.h - h) / 2,
        w,
        h,
    }
}

fn overlap(a_start: i64, a_len: i64, b_start: i64, b_len: i64) -> i64 {
    let start = a_start.max(b_start);
    let end = (a_start + a_len).min(b_start + b_len);
    (end - start).max(0)
}

fn visible_on(rect: Rect, m: Rect) -> bool {
    overlap(rect.x, rect.w, m.x, m.w) >= MIN_VISIBLE
        && overlap(rect.y, rect.h, m.y, m.h) >= MIN_VISIBLE
}

/// Returns `rect` unchanged when at least a 100x100 px area is visible on any
/// monitor; otherwise shrinks it to fit and centers it on the first monitor
/// (callers pass the primary monitor first). With no monitors, returns `rect`.
pub(crate) fn clamp_to_monitors(rect: Rect, monitors: &[Rect]) -> Rect {
    let Some(target) = monitors.first() else {
        return rect;
    };
    if monitors.iter().any(|m| visible_on(rect, *m)) {
        return rect;
    }
    let w = rect.w.min(target.w);
    let h = rect.h.min(target.h);
    Rect {
        x: target.x + (target.w - w) / 2,
        y: target.y + (target.h - h) / 2,
        w,
        h,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HD: Rect = Rect {
        x: 0,
        y: 0,
        w: 1366,
        h: 768,
    };
    const UHD: Rect = Rect {
        x: 0,
        y: 0,
        w: 3840,
        h: 2160,
    };

    #[test]
    fn first_launch_rect_is_centered_in_the_work_area() {
        let wa = Rect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };
        assert_eq!(
            first_launch_rect(wa),
            Rect {
                x: 192,
                y: 108,
                w: 1536,
                h: 864
            }
        );
        // offset work area (second monitor / top panel)
        let wa = Rect {
            x: 1920,
            y: 32,
            w: 2560,
            h: 1408,
        };
        let r = first_launch_rect(wa);
        assert_eq!((r.w, r.h), (2048, 1126));
        assert_eq!((r.x, r.y), (1920 + 256, 32 + 141));
        // tiny work area: the rect fills it exactly
        let wa = Rect {
            x: 10,
            y: 20,
            w: 800,
            h: 500,
        };
        assert_eq!(first_launch_rect(wa), wa);
    }

    #[test]
    fn first_launch_is_80_percent_on_4k() {
        assert_eq!(first_launch_size(UHD), (3072, 1728));
    }

    #[test]
    fn first_launch_enforces_min_on_1366x768() {
        // 80% = 1092x614, above the 900x600 minimum.
        assert_eq!(first_launch_size(HD), (1092, 614));
    }

    #[test]
    fn first_launch_min_is_clamped_to_tiny_work_area() {
        let tiny = Rect {
            x: 0,
            y: 0,
            w: 800,
            h: 500,
        };
        assert_eq!(first_launch_size(tiny), (800, 500));
        let small = Rect {
            x: 0,
            y: 0,
            w: 1000,
            h: 700,
        };
        assert_eq!(first_launch_size(small), (900, 600));
    }

    #[test]
    fn visible_rect_is_unchanged() {
        let r = Rect {
            x: 100,
            y: 50,
            w: 1000,
            h: 600,
        };
        assert_eq!(clamp_to_monitors(r, &[HD]), r);
    }

    #[test]
    fn partially_visible_rect_is_unchanged() {
        let r = Rect {
            x: 1266,
            y: 668,
            w: 1000,
            h: 600,
        };
        assert_eq!(clamp_to_monitors(r, &[HD]), r);
        let edge = Rect {
            x: 1300,
            y: 100,
            w: 1000,
            h: 600,
        };
        assert_ne!(clamp_to_monitors(edge, &[HD]), edge, "only 66px visible");
    }

    #[test]
    fn off_screen_rect_is_centered_on_first_monitor() {
        let r = Rect {
            x: -5000,
            y: 4000,
            w: 1000,
            h: 600,
        };
        assert_eq!(
            clamp_to_monitors(r, &[HD]),
            Rect {
                x: 183,
                y: 84,
                w: 1000,
                h: 600
            }
        );
    }

    #[test]
    fn rect_on_removed_second_monitor_moves_to_remaining_4k() {
        let r = Rect {
            x: 4000,
            y: 100,
            w: 1200,
            h: 800,
        };
        assert_eq!(
            clamp_to_monitors(r, &[UHD]),
            Rect {
                x: 1320,
                y: 680,
                w: 1200,
                h: 800
            }
        );
    }

    #[test]
    fn rect_visible_on_second_monitor_is_unchanged() {
        let second = Rect {
            x: 1366,
            y: 0,
            w: 1920,
            h: 1080,
        };
        let r = Rect {
            x: 1500,
            y: 100,
            w: 1000,
            h: 600,
        };
        assert_eq!(clamp_to_monitors(r, &[HD, second]), r);
    }

    #[test]
    fn oversized_off_screen_rect_shrinks_to_monitor() {
        let r = Rect {
            x: -9000,
            y: -9000,
            w: 5000,
            h: 3000,
        };
        assert_eq!(clamp_to_monitors(r, &[HD]), HD);
    }

    #[test]
    fn no_monitors_returns_rect() {
        let r = Rect {
            x: 1,
            y: 2,
            w: 3,
            h: 4,
        };
        assert_eq!(clamp_to_monitors(r, &[]), r);
    }
}
