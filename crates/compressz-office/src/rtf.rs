use office2pdf::error::ConvertWarning;
use office2pdf::ir::{
    Alignment, Block, Color, Document, Margins, Metadata, PageSize, Paragraph, ParagraphStyle, Run,
    StyleSheet, TextStyle,
};

use crate::odf::{make_flow_page, make_paragraph, make_run};

#[derive(Debug, Clone)]
struct RtfState {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    font_size_pt: f64,
    color_idx: usize,
    align: Alignment,
    uc: usize,
    skip_group: bool,
    in_colortbl: bool,
}

impl Default for RtfState {
    fn default() -> Self {
        Self {
            bold: false,
            italic: false,
            underline: false,
            strike: false,
            font_size_pt: 11.0,
            color_idx: 0,
            align: Alignment::Left,
            uc: 1,
            skip_group: false,
            in_colortbl: false,
        }
    }
}

fn cp1252_byte_to_char(b: u8) -> char {
    match b {
        0x80 => '\u{20AC}',
        0x82 => '\u{201A}',
        0x83 => '\u{0192}',
        0x84 => '\u{201E}',
        0x85 => '\u{2026}',
        0x86 => '\u{2020}',
        0x87 => '\u{2021}',
        0x88 => '\u{02C6}',
        0x89 => '\u{2030}',
        0x8A => '\u{0160}',
        0x8B => '\u{2039}',
        0x8C => '\u{0152}',
        0x8E => '\u{017D}',
        0x91 => '\u{2018}',
        0x92 => '\u{2019}',
        0x93 => '\u{201C}',
        0x94 => '\u{201D}',
        0x95 => '\u{2022}',
        0x96 => '\u{2013}',
        0x97 => '\u{2014}',
        0x98 => '\u{02DC}',
        0x99 => '\u{2122}',
        0x9A => '\u{0161}',
        0x9B => '\u{203A}',
        0x9C => '\u{0153}',
        0x9E => '\u{017E}',
        0x9F => '\u{0178}',
        _ => char::from(b),
    }
}

fn flush_run(runs: &mut Vec<Run>, text: &mut String, state: &RtfState, colors: &[Option<Color>]) {
    if text.is_empty() {
        return;
    }
    let color = colors.get(state.color_idx).copied().flatten();
    runs.push(make_run(
        std::mem::take(text),
        TextStyle {
            bold: if state.bold { Some(true) } else { None },
            italic: if state.italic { Some(true) } else { None },
            underline: if state.underline { Some(true) } else { None },
            strikethrough: if state.strike { Some(true) } else { None },
            font_size: Some(state.font_size_pt),
            color,
            ..TextStyle::default()
        },
    ));
}

fn flush_paragraph(
    blocks: &mut Vec<Block>,
    runs: &mut Vec<Run>,
    text: &mut String,
    state: &RtfState,
    colors: &[Option<Color>],
) {
    flush_run(runs, text, state, colors);
    let p_runs = if runs.is_empty() {
        vec![make_run(String::new(), TextStyle::default())]
    } else {
        std::mem::take(runs)
    };
    blocks.push(Block::Paragraph(Paragraph {
        style: ParagraphStyle {
            alignment: Some(state.align),
            space_after: Some(6.0),
            ..ParagraphStyle::default()
        },
        runs: p_runs,
    }));
}

pub fn convert_rtf_to_pdf(bytes: &[u8]) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
    let raw = String::from_utf8_lossy(bytes);
    let trimmed = raw.trim_start();
    if !trimmed.starts_with("{\\rtf") {
        return Err("Invalid RTF header: expected {\\rtf".to_string());
    }

    let chars: Vec<char> = trimmed.chars().collect();
    let len = chars.len();
    let mut i = 0usize;

    let mut stack: Vec<RtfState> = Vec::new();
    let mut state = RtfState::default();
    let mut blocks: Vec<Block> = Vec::new();
    let mut cur_runs: Vec<Run> = Vec::new();
    let mut cur_text = String::new();
    let mut colors: Vec<Option<Color>> = vec![None];
    let mut ct_r: Option<u8> = None;
    let mut ct_g: Option<u8> = None;
    let mut ct_b: Option<u8> = None;
    let mut skip_chars = 0usize;

    while i < len {
        let ch = chars[i];
        match ch {
            '{' => {
                if !state.skip_group && !state.in_colortbl {
                    flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                }
                stack.push(state.clone());
                i += 1;
            }
            '}' => {
                if !state.skip_group && !state.in_colortbl {
                    flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                }
                if let Some(prev) = stack.pop() {
                    state = prev;
                }
                skip_chars = 0;
                i += 1;
                if stack.is_empty() {
                    break;
                }
            }
            '\\' => {
                i += 1;
                if i >= len {
                    break;
                }
                let next = chars[i];
                if matches!(next, '\\' | '{' | '}') {
                    if !state.skip_group && !state.in_colortbl {
                        if skip_chars > 0 {
                            skip_chars -= 1;
                        } else {
                            cur_text.push(next);
                        }
                    }
                    i += 1;
                } else if next == '*' {
                    state.skip_group = true;
                    i += 1;
                } else if next == '\'' {
                    i += 1;
                    if i + 1 < len {
                        let hex: String = chars[i..i + 2].iter().collect();
                    if let Ok(byte) = u8::from_str_radix(&hex, 16) {
                        if !state.skip_group && !state.in_colortbl {
                            if skip_chars > 0 {
                                skip_chars -= 1;
                            } else {
                                cur_text.push(cp1252_byte_to_char(byte));
                            }
                        }
                    }
                        i += 2;
                    }
                } else if next == '~' {
                    if !state.skip_group && !state.in_colortbl {
                        cur_text.push('\u{00A0}');
                    }
                    i += 1;
                } else if next == '-' {
                    i += 1;
                } else if next == '_' {
                    if !state.skip_group && !state.in_colortbl {
                        cur_text.push('-');
                    }
                    i += 1;
                } else if next == '\r' || next == '\n' {
                    if !state.skip_group && !state.in_colortbl {
                        flush_paragraph(&mut blocks, &mut cur_runs, &mut cur_text, &state, &colors);
                    }
                    i += 1;
                } else if next.is_ascii_alphabetic() {
                    let word_start = i;
                    while i < len && chars[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    let word: String = chars[word_start..i].iter().collect();
                    let mut param: Option<i32> = None;
                    if i < len && (chars[i] == '-' || chars[i].is_ascii_digit()) {
                        let p_start = i;
                        if chars[i] == '-' {
                            i += 1;
                        }
                        while i < len && chars[i].is_ascii_digit() {
                            i += 1;
                        }
                        let p_str: String = chars[p_start..i].iter().collect();
                        param = p_str.parse::<i32>().ok();
                    }
                    if i < len && chars[i] == ' ' {
                        i += 1;
                    }

                    if word == "colortbl" {
                        state.in_colortbl = true;
                        colors.clear();
                        ct_r = None;
                        ct_g = None;
                        ct_b = None;
                        continue;
                    }

                    if state.in_colortbl {
                        match word.as_str() {
                            "red" => ct_r = param.map(|v| v.clamp(0, 255) as u8),
                            "green" => ct_g = param.map(|v| v.clamp(0, 255) as u8),
                            "blue" => ct_b = param.map(|v| v.clamp(0, 255) as u8),
                            _ => {}
                        }
                        continue;
                    }

                    if matches!(
                        word.as_str(),
                        "fonttbl" | "stylesheet" | "info" | "pict" | "object" | "header"
                            | "footer" | "headerl" | "headerr" | "headerf" | "footerl"
                            | "footerr" | "footerf" | "fldinst" | "themedata" | "colorschememapping"
                    ) {
                        state.skip_group = true;
                        continue;
                    }

                    if state.skip_group {
                        continue;
                    }

                    match word.as_str() {
                        "par" => flush_paragraph(&mut blocks, &mut cur_runs, &mut cur_text, &state, &colors),
                        "line" => cur_text.push('\n'),
                        "tab" => cur_text.push('\t'),
                        "page" => {
                            flush_paragraph(&mut blocks, &mut cur_runs, &mut cur_text, &state, &colors);
                            blocks.push(Block::PageBreak);
                        }
                        "emdash" => cur_text.push('\u{2014}'),
                        "endash" => cur_text.push('\u{2013}'),
                        "bullet" => cur_text.push('\u{2022}'),
                        "lquote" => cur_text.push('\u{2018}'),
                        "rquote" => cur_text.push('\u{2019}'),
                        "ldblquote" => cur_text.push('\u{201C}'),
                        "rdblquote" => cur_text.push('\u{201D}'),
                        "b" => {
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.bold = param != Some(0);
                        }
                        "i" => {
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.italic = param != Some(0);
                        }
                        "ul" => {
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.underline = param != Some(0);
                        }
                        "ulnone" => {
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.underline = false;
                        }
                        "strike" => {
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.strike = param != Some(0);
                        }
                        "fs" => {
                            if let Some(hp) = param {
                                if hp > 0 {
                                    flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                                    state.font_size_pt = (hp as f64) / 2.0;
                                }
                            }
                        }
                        "cf" => {
                            if let Some(idx) = param {
                                if idx >= 0 {
                                    flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                                    state.color_idx = idx as usize;
                                }
                            }
                        }
                        "ql" => state.align = Alignment::Left,
                        "qc" => state.align = Alignment::Center,
                        "qr" => state.align = Alignment::Right,
                        "qj" => state.align = Alignment::Justify,
                        "pard" => {
                            state.align = Alignment::Left;
                        }
                        "plain" => {
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.bold = false;
                            state.italic = false;
                            state.underline = false;
                            state.strike = false;
                            state.font_size_pt = 11.0;
                            state.color_idx = 0;
                        }
                        "uc" => {
                            if let Some(v) = param {
                                if v >= 0 {
                                    state.uc = v as usize;
                                }
                            }
                        }
                        "u" => {
                            if let Some(code_raw) = param {
                                let cp = if code_raw < 0 {
                                    (code_raw + 65536) as u32
                                } else {
                                    code_raw as u32
                                };
                                if let Some(u_ch) = char::from_u32(cp) {
                                    cur_text.push(u_ch);
                                }
                                skip_chars = state.uc;
                            }
                        }
                        _ => {}
                    }
                } else {
                    i += 1;
                }
            }
            '\r' | '\n' => {
                i += 1;
            }
            ';' if state.in_colortbl => {
                if let (Some(r), Some(g), Some(b)) = (ct_r, ct_g, ct_b) {
                    colors.push(Some(Color::new(r, g, b)));
                } else {
                    colors.push(None);
                }
                ct_r = None;
                ct_g = None;
                ct_b = None;
                i += 1;
            }
            _ => {
                if !state.skip_group && !state.in_colortbl {
                    if skip_chars > 0 {
                        skip_chars -= 1;
                    } else {
                        cur_text.push(ch);
                    }
                }
                i += 1;
            }
        }
    }

    flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
    if !cur_runs.is_empty() {
        blocks.push(Block::Paragraph(make_paragraph(
            ParagraphStyle {
                alignment: Some(state.align),
                ..ParagraphStyle::default()
            },
            cur_runs,
        )));
    }
    if blocks.is_empty() {
        blocks.push(Block::Paragraph(make_paragraph(
            ParagraphStyle::default(),
            vec![make_run(String::new(), TextStyle::default())],
        )));
    }

    let doc = Document {
        metadata: Metadata::default(),
        pages: vec![make_flow_page(PageSize::default(), Margins::default(), blocks)],
        styles: StyleSheet::default(),
    };
    let pdf = office2pdf::render_document(&doc).map_err(|e| format!("Typst PDF render error: {e}"))?;
    Ok((pdf, Vec::<ConvertWarning>::new()))
}
