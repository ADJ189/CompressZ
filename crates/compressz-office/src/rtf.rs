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

fn cp1251_byte_to_char(b: u8) -> char {
    match b {
        0x80 => '\u{0402}', 0x81 => '\u{0403}', 0x82 => '\u{201A}', 0x83 => '\u{0453}',
        0x84 => '\u{201E}', 0x85 => '\u{2026}', 0x86 => '\u{2020}', 0x87 => '\u{2021}',
        0x88 => '\u{20AC}', 0x89 => '\u{2030}', 0x8A => '\u{0409}', 0x8B => '\u{2039}',
        0x8C => '\u{040A}', 0x8D => '\u{040C}', 0x8E => '\u{040B}', 0x8F => '\u{040F}',
        0x90 => '\u{0452}', 0x91 => '\u{2018}', 0x92 => '\u{2019}', 0x93 => '\u{201C}',
        0x94 => '\u{201D}', 0x95 => '\u{2022}', 0x96 => '\u{2013}', 0x97 => '\u{2014}',
        0x99 => '\u{2122}', 0x9A => '\u{0459}', 0x9B => '\u{203A}', 0x9C => '\u{045A}',
        0x9D => '\u{045C}', 0x9E => '\u{045B}', 0x9F => '\u{045F}',
        0xA0 => '\u{00A0}', 0xA1 => '\u{040E}', 0xA2 => '\u{045E}', 0xA3 => '\u{0408}',
        0xA4 => '\u{00A4}', 0xA5 => '\u{0490}', 0xA6 => '\u{00A6}', 0xA7 => '\u{00A7}',
        0xA8 => '\u{0401}', 0xA9 => '\u{00A9}', 0xAA => '\u{0404}', 0xAB => '\u{00AB}',
        0xAC => '\u{00AC}', 0xAD => '\u{00AD}', 0xAE => '\u{00AE}', 0xAF => '\u{0407}',
        0xB0 => '\u{00B0}', 0xB1 => '\u{00B1}', 0xB2 => '\u{0406}', 0xB3 => '\u{0456}',
        0xB4 => '\u{0491}', 0xB5 => '\u{00B5}', 0xB6 => '\u{00B6}', 0xB7 => '\u{00B7}',
        0xB8 => '\u{0451}', 0xB9 => '\u{2116}', 0xBA => '\u{0454}', 0xBB => '\u{00BB}',
        0xBC => '\u{0458}', 0xBD => '\u{0405}', 0xBE => '\u{0455}', 0xBF => '\u{0457}',
        0xC0..=0xFF => char::from_u32(0x0410 + u32::from(b - 0xC0)).unwrap_or('\u{FFFD}'),
        _ => char::from(b),
    }
}

fn decode_high_table(b: u8, table: &[char; 128]) -> char {
    if b < 0x80 {
        char::from(b)
    } else {
        table[(b - 0x80) as usize]
    }
}

const CP1250_HIGH: [char; 128] = [
    '\u{20AC}', '\u{FFFD}', '\u{201A}', '\u{FFFD}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{FFFD}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{015A}', '\u{0164}', '\u{017D}', '\u{0179}',
    '\u{FFFD}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{FFFD}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{015B}', '\u{0165}', '\u{017E}', '\u{017A}',
    '\u{00A0}', '\u{02C7}', '\u{02D8}', '\u{0141}', '\u{00A4}', '\u{0104}', '\u{00A6}', '\u{00A7}',
    '\u{00A8}', '\u{00A9}', '\u{015E}', '\u{00AB}', '\u{00AC}', '\u{00AD}', '\u{00AE}', '\u{017B}',
    '\u{00B0}', '\u{00B1}', '\u{02DB}', '\u{0142}', '\u{00B4}', '\u{00B5}', '\u{00B6}', '\u{00B7}',
    '\u{00B8}', '\u{0105}', '\u{015F}', '\u{00BB}', '\u{013D}', '\u{02DD}', '\u{013E}', '\u{017C}',
    '\u{0154}', '\u{00C1}', '\u{00C2}', '\u{0102}', '\u{00C4}', '\u{0139}', '\u{0106}', '\u{00C7}',
    '\u{010C}', '\u{00C9}', '\u{0118}', '\u{00CB}', '\u{011A}', '\u{00CD}', '\u{00CE}', '\u{010E}',
    '\u{0110}', '\u{0143}', '\u{0147}', '\u{00D3}', '\u{00D4}', '\u{0150}', '\u{00D6}', '\u{00D7}',
    '\u{0158}', '\u{016E}', '\u{00DA}', '\u{0170}', '\u{00DC}', '\u{00DD}', '\u{0162}', '\u{00DF}',
    '\u{0155}', '\u{00E1}', '\u{00E2}', '\u{0103}', '\u{00E4}', '\u{013A}', '\u{0107}', '\u{00E7}',
    '\u{010D}', '\u{00E9}', '\u{0119}', '\u{00EB}', '\u{011B}', '\u{00ED}', '\u{00EE}', '\u{010F}',
    '\u{0111}', '\u{0144}', '\u{0148}', '\u{00F3}', '\u{00F4}', '\u{0151}', '\u{00F6}', '\u{00F7}',
    '\u{0159}', '\u{016F}', '\u{00FA}', '\u{0171}', '\u{00FC}', '\u{00FD}', '\u{0163}', '\u{02D9}',
];

const CP437_HIGH: [char; 128] = [
    '\u{00C7}', '\u{00FC}', '\u{00E9}', '\u{00E2}', '\u{00E4}', '\u{00E0}', '\u{00E5}', '\u{00E7}',
    '\u{00EA}', '\u{00EB}', '\u{00E8}', '\u{00EF}', '\u{00EE}', '\u{00EC}', '\u{00C4}', '\u{00C5}',
    '\u{00C9}', '\u{00E6}', '\u{00C6}', '\u{00F4}', '\u{00F6}', '\u{00F2}', '\u{00FB}', '\u{00F9}',
    '\u{00FF}', '\u{00D6}', '\u{00DC}', '\u{00A2}', '\u{00A3}', '\u{00A5}', '\u{20A7}', '\u{0192}',
    '\u{00E1}', '\u{00ED}', '\u{00F3}', '\u{00FA}', '\u{00F1}', '\u{00D1}', '\u{00AA}', '\u{00BA}',
    '\u{00BF}', '\u{2310}', '\u{00AC}', '\u{00BD}', '\u{00BC}', '\u{00A1}', '\u{00AB}', '\u{00BB}',
    '\u{2591}', '\u{2592}', '\u{2593}', '\u{2502}', '\u{2524}', '\u{2561}', '\u{2562}', '\u{2556}',
    '\u{2555}', '\u{2563}', '\u{2551}', '\u{2557}', '\u{255D}', '\u{255C}', '\u{255B}', '\u{2510}',
    '\u{2514}', '\u{2534}', '\u{252C}', '\u{251C}', '\u{2500}', '\u{253C}', '\u{255E}', '\u{255F}',
    '\u{255A}', '\u{2554}', '\u{2569}', '\u{2566}', '\u{2560}', '\u{2550}', '\u{256C}', '\u{2567}',
    '\u{2568}', '\u{2564}', '\u{2565}', '\u{2559}', '\u{2558}', '\u{2552}', '\u{2553}', '\u{256B}',
    '\u{256A}', '\u{2518}', '\u{250C}', '\u{2588}', '\u{2584}', '\u{258C}', '\u{2590}', '\u{2580}',
    '\u{03B1}', '\u{00DF}', '\u{0393}', '\u{03C0}', '\u{03A3}', '\u{03C3}', '\u{00B5}', '\u{03C4}',
    '\u{03A6}', '\u{0398}', '\u{03A9}', '\u{03B4}', '\u{221E}', '\u{03C6}', '\u{03B5}', '\u{2229}',
    '\u{2261}', '\u{00B1}', '\u{2265}', '\u{2264}', '\u{2320}', '\u{2321}', '\u{00F7}', '\u{2248}',
    '\u{00B0}', '\u{2219}', '\u{00B7}', '\u{221A}', '\u{207F}', '\u{00B2}', '\u{25A0}', '\u{00A0}',
];

const CP850_HIGH: [char; 128] = [
    '\u{00C7}', '\u{00FC}', '\u{00E9}', '\u{00E2}', '\u{00E4}', '\u{00E0}', '\u{00E5}', '\u{00E7}',
    '\u{00EA}', '\u{00EB}', '\u{00E8}', '\u{00EF}', '\u{00EE}', '\u{00EC}', '\u{00C4}', '\u{00C5}',
    '\u{00C9}', '\u{00E6}', '\u{00C6}', '\u{00F4}', '\u{00F6}', '\u{00F2}', '\u{00FB}', '\u{00F9}',
    '\u{00FF}', '\u{00D6}', '\u{00DC}', '\u{00F8}', '\u{00A3}', '\u{00D8}', '\u{00D7}', '\u{0192}',
    '\u{00E1}', '\u{00ED}', '\u{00F3}', '\u{00FA}', '\u{00F1}', '\u{00D1}', '\u{00AA}', '\u{00BA}',
    '\u{00BF}', '\u{00AE}', '\u{00AC}', '\u{00BD}', '\u{00BC}', '\u{00A1}', '\u{00AB}', '\u{00BB}',
    '\u{2591}', '\u{2592}', '\u{2593}', '\u{2502}', '\u{2524}', '\u{00C1}', '\u{00C2}', '\u{00C0}',
    '\u{00A9}', '\u{2563}', '\u{2551}', '\u{2557}', '\u{255D}', '\u{00A2}', '\u{00A5}', '\u{2510}',
    '\u{2514}', '\u{2534}', '\u{252C}', '\u{251C}', '\u{2500}', '\u{253C}', '\u{00E3}', '\u{00C3}',
    '\u{255A}', '\u{2554}', '\u{2569}', '\u{2566}', '\u{2560}', '\u{2550}', '\u{256C}', '\u{00A4}',
    '\u{00F0}', '\u{00D0}', '\u{00CA}', '\u{00CB}', '\u{00C8}', '\u{0131}', '\u{00CD}', '\u{00CE}',
    '\u{00CF}', '\u{2518}', '\u{250C}', '\u{2588}', '\u{2584}', '\u{00A6}', '\u{00CC}', '\u{2580}',
    '\u{00D3}', '\u{00DF}', '\u{00D4}', '\u{00D2}', '\u{00F5}', '\u{00D5}', '\u{00B5}', '\u{00FE}',
    '\u{00DE}', '\u{00DA}', '\u{00DB}', '\u{00D9}', '\u{00FD}', '\u{00DD}', '\u{00AF}', '\u{00B4}',
    '\u{00AD}', '\u{00B1}', '\u{2017}', '\u{00BE}', '\u{00B6}', '\u{00A7}', '\u{00F7}', '\u{00B8}',
    '\u{00B0}', '\u{00A8}', '\u{00B7}', '\u{00B9}', '\u{00B3}', '\u{00B2}', '\u{25A0}', '\u{00A0}',
];

const MACINTOSH_HIGH: [char; 128] = [
    '\u{00C4}', '\u{00C5}', '\u{00C7}', '\u{00C9}', '\u{00D1}', '\u{00D6}', '\u{00DC}', '\u{00E1}',
    '\u{00E0}', '\u{00E2}', '\u{00E4}', '\u{00E3}', '\u{00E5}', '\u{00E7}', '\u{00E9}', '\u{00E8}',
    '\u{00EA}', '\u{00EB}', '\u{00ED}', '\u{00EC}', '\u{00EE}', '\u{00EF}', '\u{00F1}', '\u{00F3}',
    '\u{00F2}', '\u{00F4}', '\u{00F6}', '\u{00F5}', '\u{00FA}', '\u{00F9}', '\u{00FB}', '\u{00FC}',
    '\u{2020}', '\u{00B0}', '\u{00A2}', '\u{00A3}', '\u{00A7}', '\u{2022}', '\u{00B6}', '\u{00DF}',
    '\u{00AE}', '\u{00A9}', '\u{2122}', '\u{00B4}', '\u{00A8}', '\u{2260}', '\u{00C6}', '\u{00D8}',
    '\u{221E}', '\u{00B1}', '\u{2264}', '\u{2265}', '\u{00A5}', '\u{00B5}', '\u{2202}', '\u{2211}',
    '\u{220F}', '\u{03C0}', '\u{222B}', '\u{00AA}', '\u{00BA}', '\u{2126}', '\u{00E6}', '\u{00F8}',
    '\u{00BF}', '\u{00A1}', '\u{00AC}', '\u{221A}', '\u{0192}', '\u{2248}', '\u{2206}', '\u{00AB}',
    '\u{00BB}', '\u{2026}', '\u{00A0}', '\u{00C0}', '\u{00C3}', '\u{00D5}', '\u{0152}', '\u{0153}',
    '\u{2013}', '\u{2014}', '\u{201C}', '\u{201D}', '\u{2018}', '\u{2019}', '\u{00F7}', '\u{25CA}',
    '\u{00FF}', '\u{0178}', '\u{2044}', '\u{20AC}', '\u{2039}', '\u{203A}', '\u{FB01}', '\u{FB02}',
    '\u{2021}', '\u{00B7}', '\u{201A}', '\u{201E}', '\u{2030}', '\u{00C2}', '\u{00CA}', '\u{00C1}',
    '\u{00CB}', '\u{00C8}', '\u{00CD}', '\u{00CE}', '\u{00CF}', '\u{00CC}', '\u{00D3}', '\u{00D4}',
    '\u{F8FF}', '\u{00D2}', '\u{00DA}', '\u{00DB}', '\u{00D9}', '\u{0131}', '\u{02C6}', '\u{02DC}',
    '\u{00AF}', '\u{02D8}', '\u{02D9}', '\u{02DA}', '\u{00B8}', '\u{02DD}', '\u{02DB}', '\u{02C7}',
];

fn cp1254_byte_to_char(b: u8) -> char {
    match b {
        0xD0 => '\u{011E}',
        0xDD => '\u{0130}',
        0xDE => '\u{015E}',
        0xF0 => '\u{011F}',
        0xFD => '\u{0131}',
        0xFE => '\u{015F}',
        _ => cp1252_byte_to_char(b),
    }
}

fn decode_codepage_bytes(bytes: &[u8], code_page: u32) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if code_page == 65001 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        let ch = match code_page {
            437 => decode_high_table(b, &CP437_HIGH),
            850 => decode_high_table(b, &CP850_HIGH),
            1250 => decode_high_table(b, &CP1250_HIGH),
            1251 => cp1251_byte_to_char(b),
            1254 => cp1254_byte_to_char(b),
            10000 => decode_high_table(b, &MACINTOSH_HIGH),
            _ => cp1252_byte_to_char(b),
        };
        out.push(ch);
    }
    out
}

fn flush_pending_bytes(pending: &mut Vec<u8>, cur_text: &mut String, code_page: u32, skip: bool) {
    if pending.is_empty() {
        return;
    }
    if !skip {
        cur_text.push_str(&decode_codepage_bytes(pending, code_page));
    }
    pending.clear();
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

#[allow(dead_code)]
pub fn convert_rtf_to_pdf(bytes: &[u8]) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
    convert_rtf_to_pdf_with_fonts(bytes, &[])
}

pub fn convert_rtf_to_pdf_with_fonts(
    bytes: &[u8],
    font_bytes: &[Vec<u8>],
) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
    let mut start = 0usize;
    while start < bytes.len() && matches!(bytes[start], b' ' | b'\t' | b'\r' | b'\n') {
        start += 1;
    }
    let trimmed = &bytes[start..];
    if !trimmed.starts_with(b"{\\rtf") {
        return Err("Invalid RTF header: expected {\\rtf".to_string());
    }

    let len = trimmed.len();
    let mut i = 0usize;

    let mut stack: Vec<RtfState> = Vec::new();
    let mut state = RtfState::default();
    let mut blocks: Vec<Block> = Vec::new();
    let mut cur_runs: Vec<Run> = Vec::new();
    let mut cur_text = String::new();
    let mut pending_bytes: Vec<u8> = Vec::new();
    let mut code_page: u32 = 1252;
    let mut pending_high_surrogate: Option<u16> = None;
    let mut colors: Vec<Option<Color>> = vec![None];
    let mut ct_r: Option<u8> = None;
    let mut ct_g: Option<u8> = None;
    let mut ct_b: Option<u8> = None;
    let mut skip_chars = 0usize;

    while i < len {
        let b = trimmed[i];
        match b {
            b'{' => {
                flush_pending_bytes(
                    &mut pending_bytes,
                    &mut cur_text,
                    code_page,
                    state.skip_group || state.in_colortbl,
                );
                pending_high_surrogate = None;
                if !state.skip_group && !state.in_colortbl {
                    flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                }
                stack.push(state.clone());
                skip_chars = 0;
                i += 1;
            }
            b'}' => {
                flush_pending_bytes(
                    &mut pending_bytes,
                    &mut cur_text,
                    code_page,
                    state.skip_group || state.in_colortbl,
                );
                pending_high_surrogate = None;
                let popping_root = stack.len() <= 1;
                if !state.skip_group && !state.in_colortbl {
                    if popping_root {
                        flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                        if !cur_runs.is_empty() {
                            flush_paragraph(&mut blocks, &mut cur_runs, &mut cur_text, &state, &colors);
                        }
                    } else {
                        flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                    }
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
            b'\\' => {
                i += 1;
                if i >= len {
                    break;
                }
                let next = trimmed[i];
                if matches!(next, b'\\' | b'{' | b'}') {
                    flush_pending_bytes(
                        &mut pending_bytes,
                        &mut cur_text,
                        code_page,
                        state.skip_group || state.in_colortbl,
                    );
                    if !state.skip_group && !state.in_colortbl {
                        if skip_chars > 0 {
                            skip_chars -= 1;
                        } else {
                            pending_high_surrogate = None;
                            cur_text.push(char::from(next));
                        }
                    }
                    i += 1;
                } else if next == b'*' {
                    flush_pending_bytes(
                        &mut pending_bytes,
                        &mut cur_text,
                        code_page,
                        state.skip_group || state.in_colortbl,
                    );
                    state.skip_group = true;
                    i += 1;
                } else if next == b'\'' {
                    i += 1;
                    if i + 1 < len {
                        if let Ok(hex) = std::str::from_utf8(&trimmed[i..i + 2]) {
                            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                                if !state.skip_group && !state.in_colortbl {
                                    if skip_chars > 0 {
                                        skip_chars -= 1;
                                    } else {
                                        pending_high_surrogate = None;
                                        pending_bytes.push(byte);
                                    }
                                }
                            }
                        }
                        i += 2;
                    }
                } else if next == b'~' {
                    flush_pending_bytes(
                        &mut pending_bytes,
                        &mut cur_text,
                        code_page,
                        state.skip_group || state.in_colortbl,
                    );
                    pending_high_surrogate = None;
                    if !state.skip_group && !state.in_colortbl {
                        cur_text.push('\u{00A0}');
                    }
                    i += 1;
                } else if next == b'-' {
                    i += 1;
                } else if next == b'_' {
                    flush_pending_bytes(
                        &mut pending_bytes,
                        &mut cur_text,
                        code_page,
                        state.skip_group || state.in_colortbl,
                    );
                    pending_high_surrogate = None;
                    if !state.skip_group && !state.in_colortbl {
                        cur_text.push('-');
                    }
                    i += 1;
                } else if next == b'\r' || next == b'\n' {
                    flush_pending_bytes(
                        &mut pending_bytes,
                        &mut cur_text,
                        code_page,
                        state.skip_group || state.in_colortbl,
                    );
                    pending_high_surrogate = None;
                    if !state.skip_group && !state.in_colortbl {
                        flush_paragraph(&mut blocks, &mut cur_runs, &mut cur_text, &state, &colors);
                    }
                    i += 1;
                } else if next.is_ascii_alphabetic() {
                    let word_start = i;
                    while i < len && trimmed[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    let word = std::str::from_utf8(&trimmed[word_start..i]).unwrap_or("");
                    let mut param: Option<i32> = None;
                    if i < len && (trimmed[i] == b'-' || trimmed[i].is_ascii_digit()) {
                        let p_start = i;
                        if trimmed[i] == b'-' {
                            i += 1;
                        }
                        while i < len && trimmed[i].is_ascii_digit() {
                            i += 1;
                        }
                        if let Ok(p_str) = std::str::from_utf8(&trimmed[p_start..i]) {
                            param = p_str.parse::<i32>().ok();
                        }
                    }
                    if i < len && trimmed[i] == b' ' {
                        i += 1;
                    }

                    if word == "bin" {
                        flush_pending_bytes(
                            &mut pending_bytes,
                            &mut cur_text,
                            code_page,
                            state.skip_group || state.in_colortbl,
                        );
                        pending_high_surrogate = None;
                        let bin_len = param.unwrap_or(0).max(0) as usize;
                        i = i.saturating_add(bin_len).min(len);
                        continue;
                    }

                    if word == "colortbl" {
                        flush_pending_bytes(
                            &mut pending_bytes,
                            &mut cur_text,
                            code_page,
                            state.skip_group || state.in_colortbl,
                        );
                        state.in_colortbl = true;
                        colors.clear();
                        ct_r = None;
                        ct_g = None;
                        ct_b = None;
                        continue;
                    }

                    if state.in_colortbl {
                        match word {
                            "red" => ct_r = param.map(|v| v.clamp(0, 255) as u8),
                            "green" => ct_g = param.map(|v| v.clamp(0, 255) as u8),
                            "blue" => ct_b = param.map(|v| v.clamp(0, 255) as u8),
                            _ => {}
                        }
                        continue;
                    }

                    if matches!(
                        word,
                        "fonttbl" | "stylesheet" | "info" | "pict" | "object" | "header"
                            | "footer" | "headerl" | "headerr" | "headerf" | "footerl"
                            | "footerr" | "footerf" | "fldinst" | "themedata" | "colorschememapping"
                    ) {
                        flush_pending_bytes(
                            &mut pending_bytes,
                            &mut cur_text,
                            code_page,
                            state.skip_group || state.in_colortbl,
                        );
                        pending_high_surrogate = None;
                        state.skip_group = true;
                        continue;
                    }

                    if state.skip_group {
                        continue;
                    }

                    match word {
                        "ansicpg" | "cpg" => {
                            if let Some(cp) = param {
                                if cp > 0 {
                                    flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                                    code_page = cp as u32;
                                }
                            }
                        }
                        "ansi" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            code_page = 1252;
                        }
                        "mac" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            code_page = 10000;
                        }
                        "pc" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            code_page = 437;
                        }
                        "pca" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            code_page = 850;
                        }
                        "par" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            flush_paragraph(&mut blocks, &mut cur_runs, &mut cur_text, &state, &colors);
                        }
                        "line" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\n');
                        }
                        "tab" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\t');
                        }
                        "page" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            flush_paragraph(&mut blocks, &mut cur_runs, &mut cur_text, &state, &colors);
                            blocks.push(Block::PageBreak);
                        }
                        "emdash" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\u{2014}');
                        }
                        "endash" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\u{2013}');
                        }
                        "bullet" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\u{2022}');
                        }
                        "lquote" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\u{2018}');
                        }
                        "rquote" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\u{2019}');
                        }
                        "ldblquote" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\u{201C}');
                        }
                        "rdblquote" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            pending_high_surrogate = None;
                            cur_text.push('\u{201D}');
                        }
                        "b" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.bold = param != Some(0);
                        }
                        "i" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.italic = param != Some(0);
                        }
                        "ul" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.underline = param != Some(0);
                        }
                        "ulnone" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.underline = false;
                        }
                        "strike" => {
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                            state.strike = param != Some(0);
                        }
                        "fs" => {
                            if let Some(hp) = param {
                                if hp > 0 {
                                    flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                                    flush_run(&mut cur_runs, &mut cur_text, &state, &colors);
                                    state.font_size_pt = (hp as f64) / 2.0;
                                }
                            }
                        }
                        "cf" => {
                            if let Some(idx) = param {
                                if idx >= 0 {
                                    flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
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
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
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
                            flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                            if let Some(code_raw) = param {
                                let cp = if code_raw < 0 {
                                    (code_raw + 65536) as u32
                                } else {
                                    code_raw as u32
                                };
                                if (0xD800..=0xDBFF).contains(&cp) {
                                    pending_high_surrogate = Some(cp as u16);
                                } else if (0xDC00..=0xDFFF).contains(&cp) {
                                    if let Some(hi) = pending_high_surrogate.take() {
                                        let combined = 0x10000
                                            + ((u32::from(hi) - 0xD800) << 10)
                                            + (cp - 0xDC00);
                                        if let Some(u_ch) = char::from_u32(combined) {
                                            cur_text.push(u_ch);
                                        }
                                    }
                                } else {
                                    pending_high_surrogate = None;
                                    if let Some(u_ch) = char::from_u32(cp) {
                                        cur_text.push(u_ch);
                                    }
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
            b'\r' | b'\n' => {
                i += 1;
            }
            b';' if state.in_colortbl => {
                if let (Some(r), Some(g), Some(b_c)) = (ct_r, ct_g, ct_b) {
                    colors.push(Some(Color::new(r, g, b_c)));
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
                    } else if b >= 0x80 {
                        pending_high_surrogate = None;
                        pending_bytes.push(b);
                    } else {
                        flush_pending_bytes(&mut pending_bytes, &mut cur_text, code_page, false);
                        pending_high_surrogate = None;
                        cur_text.push(char::from(b));
                    }
                }
                i += 1;
            }
        }
    }

    flush_pending_bytes(
        &mut pending_bytes,
        &mut cur_text,
        code_page,
        state.skip_group || state.in_colortbl,
    );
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
    let pdf = crate::render_document_with_fonts(&doc, font_bytes)?;
    Ok((pdf, Vec::<ConvertWarning>::new()))
}
