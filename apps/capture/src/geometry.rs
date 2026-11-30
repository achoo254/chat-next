//! Rectangles of a frozen screen frame, in its own pixels: the region a drag
//! picks (any direction, clamped to the frame), where the action bar goes
//! (under it, flipped above when there is no room) and where the tool column
//! goes (beside it).

/// A rectangle in pixels of a captured monitor (origin at its top left).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

impl Rect {
    pub fn new(x: i32, y: i32, w: u32, h: u32) -> Self {
        Self { x, y, w, h }
    }

    pub fn right(&self) -> i32 {
        self.x + self.w as i32
    }

    pub fn bottom(&self) -> i32 {
        self.y + self.h as i32
    }

    pub fn contains(&self, px: i32, py: i32) -> bool {
        px >= self.x && px < self.right() && py >= self.y && py < self.bottom()
    }

    pub fn overlaps(&self, other: &Rect) -> bool {
        self.x < other.right() && other.x < self.right() && self.y < other.bottom() && other.y < self.bottom()
    }

    pub fn is_empty(&self) -> bool {
        self.w == 0 || self.h == 0
    }
}

/// A drag from `a` to `b` as a region of a `width` × `height` frame: any
/// direction, clamped to the frame; none when it is smaller than `min` pixels
/// on a side (a click, not a region).
pub fn drag_rect(a: (i32, i32), b: (i32, i32), width: u32, height: u32, min: u32) -> Option<Rect> {
    let clamp_x = |v: i32| v.clamp(0, width as i32);
    let clamp_y = |v: i32| v.clamp(0, height as i32);
    let (x0, x1) = (clamp_x(a.0.min(b.0)), clamp_x(a.0.max(b.0)));
    let (y0, y1) = (clamp_y(a.1.min(b.1)), clamp_y(a.1.max(b.1)));
    let (w, h) = ((x1 - x0) as u32, (y1 - y0) as u32);
    if w < min || h < min {
        return None;
    }
    Some(Rect::new(x0, y0, w, h))
}

/// Where a `bar_w` × `bar_h` toolbar goes for a region: right-aligned under it
/// with a `gap`, above it when it would leave the frame below, inside its
/// bottom when neither fits; always within the frame horizontally.
pub fn toolbar_rect(region: Rect, bar_w: u32, bar_h: u32, gap: u32, width: u32, height: u32) -> Rect {
    let max_x = (width as i32 - bar_w as i32).max(0);
    let x = (region.right() - bar_w as i32).clamp(0, max_x);
    let below = region.bottom() + gap as i32;
    let above = region.y - gap as i32 - bar_h as i32;
    let y = if below + bar_h as i32 <= height as i32 {
        below
    } else if above >= 0 {
        above
    } else {
        (region.bottom() - bar_h as i32 - gap as i32).max(0)
    };
    Rect::new(x, y, bar_w, bar_h)
}

/// Where a `w` × `h` tool column goes for a region whose action bar is `bar`:
/// on its right, else its left, else beside the bar, its bottom on the
/// region's where it fits; inside the region's right when there is no room
/// around it. Within the frame and never on the bar, unless the frame is too
/// small for both.
pub fn column_rect(region: Rect, bar: Rect, w: u32, h: u32, gap: u32, width: u32, height: u32) -> Rect {
    let (cw, ch, gap) = (w as i32, h as i32, gap as i32);
    let max_y = (height as i32 - ch).max(0);
    let aligned = (region.bottom() - ch).clamp(0, max_y);
    let ys = [aligned, bar.y - gap - ch, bar.bottom() + gap];
    let frame = Rect::new(0, 0, width, height);
    let free = |x: i32, y: i32| {
        let r = Rect::new(x, y, w, h);
        (x >= 0 && y >= 0 && r.right() <= frame.right() && r.bottom() <= frame.bottom() && !r.overlaps(&bar)).then_some(r)
    };
    let around = [region.right() + gap, region.x - gap - cw, bar.right() + gap, bar.x - gap - cw];
    let inside = region.right() - gap - cw;
    around
        .iter()
        .flat_map(|x| ys.iter().map(move |y| (*x, *y)))
        .filter_map(|(x, y)| free(x, y))
        .find(|r| !r.overlaps(&region))
        .or_else(|| ys.iter().find_map(|y| free(inside, *y)))
        .unwrap_or_else(|| Rect::new(inside.clamp(0, (width as i32 - cw).max(0)), aligned, w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The column for a region, with the bar the overlay gives it.
    fn column(region: Rect) -> (Rect, Rect) {
        let bar = toolbar_rect(region, 400, 40, 8, 1920, 1080);
        (column_rect(region, bar, 42, 330, 8, 1920, 1080), bar)
    }

    #[test]
    fn the_column_goes_right_of_the_region_then_left_then_inside() {
        assert_eq!(column(Rect::new(800, 500, 300, 200)).0, Rect::new(1108, 370, 42, 330));
        assert_eq!(column(Rect::new(1600, 500, 320, 200)).0, Rect::new(1550, 370, 42, 330));
        let (inside, bar) = column(Rect::new(0, 0, 1920, 1080));
        assert_eq!(inside, Rect::new(1870, bar.y - 8 - 330, 42, 330));
    }

    #[test]
    fn the_column_is_in_the_frame_and_off_the_bar_and_the_region_wherever_a_small_region_is() {
        let frame = Rect::new(0, 0, 1920, 1080);
        for x in (0..=1860).step_by(60) {
            for y in (0..=1020).step_by(60) {
                let region = Rect::new(x, y, 60, 60);
                let (c, bar) = column(region);
                assert!(
                    c.x >= 0 && c.y >= 0 && c.right() <= frame.right() && c.bottom() <= frame.bottom(),
                    "{region:?} {c:?}"
                );
                assert!(!c.overlaps(&bar) && !c.overlaps(&region), "{region:?} {bar:?} {c:?}");
            }
        }
    }

    #[test]
    fn a_drag_in_any_direction_is_the_same_region() {
        let r = Rect::new(100, 50, 300, 200);
        assert_eq!(drag_rect((100, 50), (400, 250), 1920, 1080, 4), Some(r));
        assert_eq!(drag_rect((400, 250), (100, 50), 1920, 1080, 4), Some(r));
        assert_eq!(drag_rect((100, 250), (400, 50), 1920, 1080, 4), Some(r));
    }

    #[test]
    fn a_drag_past_the_frame_is_clamped_and_a_click_is_no_region() {
        assert_eq!(drag_rect((-50, -50), (5000, 5000), 1920, 1080, 4), Some(Rect::new(0, 0, 1920, 1080)));
        assert_eq!(drag_rect((10, 10), (12, 300), 1920, 1080, 4), None);
        assert_eq!(drag_rect((10, 10), (10, 10), 1920, 1080, 4), None);
    }

    #[test]
    fn the_toolbar_goes_under_the_region_then_above_then_inside() {
        let (w, h) = (1920, 1080);
        let under = toolbar_rect(Rect::new(100, 100, 600, 300), 400, 40, 8, w, h);
        assert_eq!(under, Rect::new(300, 408, 400, 40));
        let above = toolbar_rect(Rect::new(100, 700, 600, 370), 400, 40, 8, w, h);
        assert_eq!(above, Rect::new(300, 652, 400, 40));
        let inside = toolbar_rect(Rect::new(0, 0, 1920, 1080), 400, 40, 8, w, h);
        assert_eq!(inside, Rect::new(1520, 1032, 400, 40));
    }

    #[test]
    fn the_toolbar_stays_inside_the_frame_for_a_small_region_at_the_left_edge() {
        let bar = toolbar_rect(Rect::new(0, 100, 50, 50), 400, 40, 8, 1920, 1080);
        assert_eq!(bar.x, 0);
    }
}
