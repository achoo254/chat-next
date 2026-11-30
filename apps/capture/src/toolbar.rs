//! The two panels around the picked region: a column beside it with the five
//! tools, the four colours and undo, and a bar under it with copy, save, ask
//! AI, the main button and close. The main button's words follow where the
//! capture was asked from. Each is laid out in its own pixels from its top
//! left; the overlay places them with `geometry::column_rect` and
//! `geometry::toolbar_rect`, and asks `Panel::hit` which button a click is on.

use crate::annotate::{Tool, COLORS};
use crate::wire::{Action, Origin};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Tool(Tool),
    Color(usize),
    Undo,
    Act(Action),
    Close,
}

/// The overlay's words, in the system's language (tunelo passes it).
pub struct Words {
    pub copy: &'static str,
    pub save: &'static str,
    pub ask_ai: &'static str,
    pub send: &'static str,
    pub to_tray: &'static str,
    pub to_ai: &'static str,
    pub hint: &'static str,
}

pub const VI: Words = Words {
    copy: "Sao chép",
    save: "Lưu",
    ask_ai: "Hỏi AI",
    send: "Gửi",
    to_tray: "Thêm vào khay",
    to_ai: "Gửi cho AI",
    hint: "Kéo để chọn vùng · Esc để thoát",
};

pub const EN: Words = Words {
    copy: "Copy",
    save: "Save",
    ask_ai: "Ask AI",
    send: "Send",
    to_tray: "Add to tray",
    to_ai: "Give to AI",
    hint: "Drag to pick a region · Esc to close",
};

pub const ZH: Words = Words {
    copy: "复制",
    save: "保存",
    ask_ai: "问 AI",
    send: "发送",
    to_tray: "加入待发送",
    to_ai: "交给 AI",
    hint: "拖动选择区域 · Esc 退出",
};

/// The words for a language tag ("vi", "en-US", "zh-CN"…); Vietnamese by default.
pub fn words_for(lang: &str) -> &'static Words {
    let lang = lang.to_ascii_lowercase();
    if lang.starts_with("zh") {
        &ZH
    } else if lang.starts_with("en") {
        &EN
    } else {
        &VI
    }
}

impl Words {
    pub fn main_label(&self, origin: Origin) -> &'static str {
        match origin {
            Origin::Hotkey => self.send,
            Origin::Chat => self.to_tray,
            Origin::Ai => self.to_ai,
        }
    }
}

/// Sizes in panel pixels at scale 1: a bar button's height, the column's
/// shorter one (it stays short beside a small region), and the space between.
pub const BAR_BUTTON_H: f32 = 32.0;
pub const COLUMN_BUTTON_H: f32 = 28.0;
pub const ICON_W: f32 = 34.0;
pub const GAP: f32 = 4.0;
pub const COLUMN_GAP: f32 = 2.0;
pub const SEP: f32 = 8.0;
pub const PAD: f32 = 4.0;

/// One laid-out button: where it is in its panel and what it shows.
#[derive(Clone, Debug, PartialEq)]
pub struct Slot {
    pub button: Button,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// The words of a text button; none for an icon.
    pub label: Option<&'static str>,
}

/// Buttons on one background, with its size.
#[derive(Clone, Debug, PartialEq)]
pub struct Panel {
    pub slots: Vec<Slot>,
    pub w: f32,
    pub h: f32,
}

impl Panel {
    /// The button under a point given in panel pixels.
    pub fn hit(&self, x: f32, y: f32) -> Option<Button> {
        let on = |s: &&Slot| x >= s.x && x < s.x + s.w && y >= s.y && y < s.y + s.h;
        self.slots.iter().find(on).map(|s| s.button)
    }
}

/// What to draw with, from top to bottom: the tools, the colours, undo.
pub fn tool_column() -> Panel {
    let tools = Tool::ALL.map(Button::Tool).to_vec();
    let colors = (0..COLORS.len()).map(Button::Color).collect();
    let mut slots = Vec::new();
    let mut y = PAD;
    for group in [tools, colors, vec![Button::Undo]] {
        for button in group {
            slots.push(Slot {
                button,
                x: PAD,
                y,
                w: ICON_W,
                h: COLUMN_BUTTON_H,
                label: None,
            });
            y += COLUMN_BUTTON_H + COLUMN_GAP;
        }
        y += SEP;
    }
    Panel {
        slots,
        w: ICON_W + 2.0 * PAD,
        h: y - SEP - COLUMN_GAP + PAD,
    }
}

/// What to do with the picture, from left to right; `measure` gives a label's width at scale 1.
pub fn action_bar(origin: Origin, words: &Words, measure: impl Fn(&str) -> f32) -> Panel {
    let mut buttons = vec![(Button::Act(Action::Copy), Some(words.copy)), (Button::Act(Action::Save), Some(words.save))];
    // The AI's own capture has no "ask AI": the picture goes to it anyway.
    if origin != Origin::Ai {
        buttons.push((Button::Act(Action::AskAi), Some(words.ask_ai)));
    }
    buttons.push((Button::Act(Action::Main), Some(words.main_label(origin))));
    buttons.push((Button::Close, None));
    let mut slots = Vec::new();
    let mut x = PAD;
    for (button, label) in buttons {
        let w = label.map_or(ICON_W, |l| (measure(l) + 24.0).max(ICON_W));
        slots.push(Slot {
            button,
            x,
            y: PAD,
            w,
            h: BAR_BUTTON_H,
            label,
        });
        x += w + GAP;
    }
    Panel {
        slots,
        w: x - GAP + PAD,
        h: BAR_BUTTON_H + 2.0 * PAD,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MEASURE: fn(&str) -> f32 = |s| s.chars().count() as f32 * 8.0;

    fn buttons(panel: &Panel) -> Vec<Button> {
        panel.slots.iter().map(|s| s.button).collect()
    }

    #[test]
    fn the_column_has_the_five_tools_four_colours_and_undo_in_order() {
        let column = tool_column();
        let all = buttons(&column);
        assert_eq!(&all[..5], &Tool::ALL.map(Button::Tool));
        assert_eq!(&all[5..9], &[Button::Color(0), Button::Color(1), Button::Color(2), Button::Color(3)]);
        assert_eq!(&all[9..], &[Button::Undo]);
        let last = column.slots.last().unwrap();
        assert!((column.h - (last.y + last.h + PAD)).abs() < 0.01);
    }

    #[test]
    fn the_bar_has_the_actions_in_order() {
        let bar = action_bar(Origin::Hotkey, &VI, MEASURE);
        assert_eq!(
            buttons(&bar),
            [
                Button::Act(Action::Copy),
                Button::Act(Action::Save),
                Button::Act(Action::AskAi),
                Button::Act(Action::Main),
                Button::Close
            ]
        );
        let last = bar.slots.last().unwrap();
        assert!((bar.w - (last.x + last.w + PAD)).abs() < 0.01);
    }

    #[test]
    fn the_main_button_says_where_the_picture_goes() {
        let label = |o| {
            action_bar(o, &VI, MEASURE)
                .slots
                .into_iter()
                .find(|s| s.button == Button::Act(Action::Main))
                .and_then(|s| s.label)
        };
        assert_eq!(label(Origin::Hotkey), Some("Gửi"));
        assert_eq!(label(Origin::Chat), Some("Thêm vào khay"));
        assert_eq!(label(Origin::Ai), Some("Gửi cho AI"));
        let ai = action_bar(Origin::Ai, &VI, MEASURE);
        assert!(!ai.slots.iter().any(|s| s.button == Button::Act(Action::AskAi)));
    }

    #[test]
    fn a_click_finds_its_button_and_the_gaps_find_none() {
        let column = tool_column();
        let first = &column.slots[0];
        assert_eq!(column.hit(first.x + 1.0, first.y + 1.0), Some(Button::Tool(Tool::Frame)));
        assert_eq!(column.hit(first.x + 1.0, first.y + first.h + COLUMN_GAP / 2.0), None);
        let bar = action_bar(Origin::Chat, &EN, MEASURE);
        let copy = &bar.slots[0];
        assert_eq!(bar.hit(copy.x + copy.w + GAP / 2.0, 20.0), None);
        assert_eq!(bar.hit(copy.x + 1.0, bar.h + 1.0), None);
        let close = bar.slots.last().unwrap();
        assert_eq!(bar.hit(close.x + 2.0, 20.0), Some(Button::Close));
    }

    #[test]
    fn the_language_picks_the_words() {
        assert_eq!(words_for("en-US").send, "Send");
        assert_eq!(words_for("zh-CN").send, "发送");
        assert_eq!(words_for("vi").send, "Gửi");
        assert_eq!(words_for("").send, "Gửi");
    }
}
