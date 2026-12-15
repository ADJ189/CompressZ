use std::collections::{BTreeMap, HashMap};
use std::io::{Cursor, Read};

use office2pdf::error::ConvertWarning;
use office2pdf::ir::{
    Alignment, Block, CellBorder, BorderLineStyle, BorderSide, Color, Document, FixedElement,
    FixedElementKind, FixedPage, FlowPage, ImageData, ImageFormat, Insets, List, ListItem,
    ListKind, ListLevelStyle, Margins, Metadata, Page, PageSize, Paragraph, ParagraphStyle, Run,
    SheetPage, StyleSheet, Table, TableCell, TableRow, TextBoxData, TextBoxVerticalAlign,
    TextStyle,
};
use roxmltree::{Document as XmlDoc, Node};
use zip::ZipArchive;

pub const MAX_ARCHIVE_ENTRIES: usize = 600;
pub const MAX_ENTRY_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ODS_ROWS: usize = 5000;
const MAX_ODS_COLS: usize = 256;
const MAX_ODS_TOTAL_CELLS: usize = 250_000;
const MAX_ODS_TOTAL_TEXT_BYTES: usize = 16 * 1024 * 1024;

type ListStylesMap = HashMap<String, HashMap<u32, ListKind>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OdfFormat {
    Odt,
    Ods,
    Odp,
}

#[derive(Debug, Clone, Default)]
struct OdfStyleDef {
    parent: Option<String>,
    bold: Option<bool>,
    italic: Option<bool>,
    underline: Option<bool>,
    strike: Option<bool>,
    font_size_pt: Option<f64>,
    color: Option<Color>,
    font_family: Option<String>,
    align: Option<Alignment>,
    space_before: Option<f64>,
    space_after: Option<f64>,
    break_before_page: Option<bool>,
}

#[derive(Debug, Clone)]
struct OdfPageLayout {
    width_pt: f64,
    height_pt: f64,
    margins: Margins,
}

impl Default for OdfPageLayout {
    fn default() -> Self {
        Self {
            width_pt: 595.28,
            height_pt: 841.89,
            margins: Margins::default(),
        }
    }
}

pub fn normalize_zip_path(raw: &str) -> Option<String> {
    let replaced = raw.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop()?;
            continue;
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

pub fn read_zip_entries_bounded(bytes: &[u8]) -> Result<HashMap<String, Vec<u8>>, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Invalid ZIP container: {e}"))?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(format!(
            "Archive exceeds maximum allowed entry count ({MAX_ARCHIVE_ENTRIES})"
        ));
    }

    let mut entries = HashMap::with_capacity(archive.len());
    let mut total_bytes: u64 = 0;

    for idx in 0..archive.len() {
        let mut file = archive
            .by_index(idx)
            .map_err(|e| format!("Failed reading archive entry #{idx}: {e}"))?;
        if file.is_dir() {
            continue;
        }
        if file.size() > MAX_ENTRY_BYTES {
            return Err("Archive entry exceeds 32 MiB safety cap".to_string());
        }
        let Ok(raw_name) = file.name() else {
            continue;
        };
        let Some(clean_name) = normalize_zip_path(&raw_name) else {
            continue;
        };

        let mut buf = Vec::with_capacity((file.size() as usize).min(1024 * 1024));
        let mut limited = (&mut file).take(MAX_ENTRY_BYTES + 1);
        limited
            .read_to_end(&mut buf)
            .map_err(|e| format!("Failed decompressing archive entry {clean_name}: {e}"))?;
        if (buf.len() as u64) > MAX_ENTRY_BYTES {
            return Err("Archive entry exceeded 32 MiB uncompressed cap".to_string());
        }
        total_bytes = total_bytes.saturating_add(buf.len() as u64);
        if total_bytes > MAX_TOTAL_BYTES {
            return Err("Archive uncompressed payload exceeds 128 MiB safety cap".to_string());
        }
        entries.insert(clean_name, buf);
    }

    Ok(entries)
}

pub fn parse_length_pt(raw: &str) -> Option<f64> {
    parse_signed_length_pt(raw).filter(|v| *v >= 0.0)
}

pub fn parse_signed_length_pt(raw: &str) -> Option<f64> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    let (num_str, factor) = if let Some(v) = s.strip_suffix("pt") {
        (v, 1.0)
    } else if let Some(v) = s.strip_suffix("in") {
        (v, 72.0)
    } else if let Some(v) = s.strip_suffix("cm") {
        (v, 72.0 / 2.54)
    } else if let Some(v) = s.strip_suffix("mm") {
        (v, 72.0 / 25.4)
    } else if let Some(v) = s.strip_suffix("px") {
        (v, 0.75)
    } else {
        (s.as_str(), 1.0)
    };
    let val: f64 = num_str.trim().parse().ok()?;
    if val.is_finite() {
        Some(val * factor)
    } else {
        None
    }
}

pub fn parse_hex_color(raw: &str) -> Option<Color> {
    let clean = raw.trim().strip_prefix('#')?;
    if clean.len() == 6 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        let r = u8::from_str_radix(&clean[0..2], 16).ok()?;
        let g = u8::from_str_radix(&clean[2..4], 16).ok()?;
        let b = u8::from_str_radix(&clean[4..6], 16).ok()?;
        return Some(Color::new(r, g, b));
    }
    if clean.len() == 3 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        let r = u8::from_str_radix(&clean[0..1], 16).ok()? * 17;
        let g = u8::from_str_radix(&clean[1..2], 16).ok()? * 17;
        let b = u8::from_str_radix(&clean[2..3], 16).ok()? * 17;
        return Some(Color::new(r, g, b));
    }
    None
}

pub fn detect_image_format(path: &str, bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(ImageFormat::Png);
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(ImageFormat::Jpeg);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(ImageFormat::Gif);
    }
    if bytes.starts_with(b"BM") {
        return Some(ImageFormat::Bmp);
    }
    if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        return Some(ImageFormat::Tiff);
    }
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".svg") {
        return Some(ImageFormat::Svg);
    }
    None
}

pub fn make_run(text: String, style: TextStyle) -> Run {
    Run {
        text,
        style,
        href: None,
        footnote: None,
        inline_box: None,
    }
}

pub fn make_paragraph(style: ParagraphStyle, runs: Vec<Run>) -> Paragraph {
    Paragraph { style, runs }
}

pub fn make_flow_page(
    size: PageSize,
    margins: Margins,
    content: Vec<Block>,
) -> Page {
    Page::Flow(FlowPage {
        size,
        margins,
        content,
        header: None,
        footer: None,
        first_header: None,
        first_footer: None,
        columns: None,
        line_grid_pitch: None,
        line_grid_snaps_lines: false,
        page_numbering: None,
        page_borders: None,
        line_numbering: None,
        vertical_alignment: None,
    })
}

fn attr_local<'a>(node: Node<'a, 'a>, local: &str) -> Option<&'a str> {
    node.attributes()
        .find(|a| a.name() == local)
        .map(|a| a.value())
}

fn parse_align(val: &str) -> Option<Alignment> {
    match val.trim().to_ascii_lowercase().as_str() {
        "center" => Some(Alignment::Center),
        "end" | "right" => Some(Alignment::Right),
        "justify" => Some(Alignment::Justify),
        "start" | "left" => Some(Alignment::Left),
        _ => None,
    }
}

fn collect_styles_from_xml(
    doc: &XmlDoc<'_>,
    styles: &mut HashMap<String, OdfStyleDef>,
    list_styles: &mut ListStylesMap,
    page_layout: &mut OdfPageLayout,
) {
    for node in doc.descendants().filter(|n| n.is_element()) {
        match node.tag_name().name() {
            "style" => {
                let Some(name) = attr_local(node, "name") else {
                    continue;
                };
                let mut def = OdfStyleDef {
                    parent: attr_local(node, "parent-style-name").map(str::to_string),
                    ..Default::default()
                };
                for child in node.children().filter(|c| c.is_element()) {
                    match child.tag_name().name() {
                        "text-properties" => {
                            if let Some(w) = attr_local(child, "font-weight") {
                                def.bold = Some(w.eq_ignore_ascii_case("bold"));
                            }
                            if let Some(st) = attr_local(child, "font-style") {
                                def.italic = Some(
                                    st.eq_ignore_ascii_case("italic")
                                        || st.eq_ignore_ascii_case("oblique"),
                                );
                            }
                            if let Some(ul) = attr_local(child, "text-underline-style") {
                                def.underline = Some(!ul.eq_ignore_ascii_case("none"));
                            }
                            if let Some(lt) = attr_local(child, "text-line-through-style") {
                                def.strike = Some(!lt.eq_ignore_ascii_case("none"));
                            }
                            if let Some(pt) = attr_local(child, "font-size").and_then(parse_length_pt) {
                                if pt > 0.0 {
                                    def.font_size_pt = Some(pt);
                                }
                            }
                            if let Some(rgb) = attr_local(child, "color").and_then(parse_hex_color) {
                                def.color = Some(rgb);
                            }
                            if let Some(ff) = attr_local(child, "font-name")
                                .or_else(|| attr_local(child, "font-family"))
                            {
                                let clean = ff.trim_matches('\'').trim_matches('"').trim();
                                if !clean.is_empty() {
                                    def.font_family = Some(clean.to_string());
                                }
                            }
                        }
                        "paragraph-properties" => {
                            if let Some(ta) = attr_local(child, "text-align") {
                                def.align = parse_align(ta);
                            }
                            if let Some(mt) = attr_local(child, "margin-top") {
                                def.space_before = parse_length_pt(mt);
                            }
                            if let Some(mb) = attr_local(child, "margin-bottom") {
                                def.space_after = parse_length_pt(mb);
                            }
                            if let Some(bb) = attr_local(child, "break-before") {
                                if bb.trim().eq_ignore_ascii_case("page") {
                                    def.break_before_page = Some(true);
                                }
                            }
                        }
                        _ => {}
                    }
                }
                styles.insert(name.to_string(), def);
            }
            "list-style" => {
                let Some(name) = attr_local(node, "name") else {
                    continue;
                };
                let mut levels = HashMap::new();
                for child in node.children().filter(|c| c.is_element()) {
                    let level = attr_local(child, "level")
                        .and_then(|v| v.parse::<u32>().ok())
                        .unwrap_or(1);
                    match child.tag_name().name() {
                        "list-level-style-number" => {
                            levels.insert(level, ListKind::Ordered);
                        }
                        "list-level-style-bullet" => {
                            levels.insert(level, ListKind::Unordered);
                        }
                        _ => {}
                    }
                }
                if !levels.is_empty() {
                    list_styles.insert(name.to_string(), levels);
                }
            }
            "page-layout-properties" => {
                if let Some(w) = attr_local(node, "page-width").and_then(parse_length_pt) {
                    if w > 36.0 {
                        page_layout.width_pt = w;
                    }
                }
                if let Some(h) = attr_local(node, "page-height").and_then(parse_length_pt) {
                    if h > 36.0 {
                        page_layout.height_pt = h;
                    }
                }
                if let Some(m) = attr_local(node, "margin-top").and_then(parse_length_pt) {
                    page_layout.margins.top = m;
                }
                if let Some(m) = attr_local(node, "margin-bottom").and_then(parse_length_pt) {
                    page_layout.margins.bottom = m;
                }
                if let Some(m) = attr_local(node, "margin-left").and_then(parse_length_pt) {
                    page_layout.margins.left = m;
                }
                if let Some(m) = attr_local(node, "margin-right").and_then(parse_length_pt) {
                    page_layout.margins.right = m;
                }
            }
            _ => {}
        }
    }
}

fn resolve_style(
    name: Option<&str>,
    styles: &HashMap<String, OdfStyleDef>,
) -> (ParagraphStyle, TextStyle, bool) {
    let mut chain: Vec<&OdfStyleDef> = Vec::new();
    let mut cur = name;
    for _ in 0..16 {
        let Some(k) = cur else { break };
        let Some(def) = styles.get(k) else { break };
        chain.push(def);
        cur = def.parent.as_deref();
    }

    let mut p_style = ParagraphStyle::default();
    let mut t_style = TextStyle::default();
    let mut break_before_page = false;
    for def in chain.into_iter().rev() {
        if let Some(a) = def.align {
            p_style.alignment = Some(a);
        }
        if let Some(sb) = def.space_before {
            p_style.space_before = Some(sb);
        }
        if let Some(sa) = def.space_after {
            p_style.space_after = Some(sa);
        }
        if let Some(bb) = def.break_before_page {
            break_before_page = bb;
        }
        if let Some(b) = def.bold {
            t_style.bold = Some(b);
        }
        if let Some(i) = def.italic {
            t_style.italic = Some(i);
        }
        if let Some(u) = def.underline {
            t_style.underline = Some(u);
        }
        if let Some(s) = def.strike {
            t_style.strikethrough = Some(s);
        }
        if let Some(sz) = def.font_size_pt {
            t_style.font_size = Some(sz);
        }
        if let Some(col) = def.color {
            t_style.color = Some(col);
        }
        if let Some(ref ff) = def.font_family {
            t_style.font_family = Some(ff.clone());
        }
    }
    (p_style, t_style, break_before_page)
}

fn parse_metadata(entries: &HashMap<String, Vec<u8>>) -> Metadata {
    let mut meta = Metadata::default();
    let Some(bytes) = entries.get("meta.xml") else {
        return meta;
    };
    let Ok(xml) = std::str::from_utf8(bytes) else {
        return meta;
    };
    let Ok(doc) = XmlDoc::parse(xml) else {
        return meta;
    };
    for node in doc.descendants().filter(|n| n.is_element()) {
        let text = node.text().map(str::trim).filter(|s| !s.is_empty());
        match node.tag_name().name() {
            "title" => meta.title = text.map(str::to_string),
            "creator" | "initial-creator" if meta.author.is_none() => {
                meta.author = text.map(str::to_string);
            }
            "subject" => meta.subject = text.map(str::to_string),
            _ => {}
        }
    }
    meta
}

fn apply_heading_text_defaults(node: Node<'_, '_>, t_style: &mut TextStyle) -> u8 {
    let lvl = attr_local(node, "outline-level")
        .and_then(|v| v.parse::<u8>().ok())
        .unwrap_or(1)
        .clamp(1, 6);
    if t_style.bold.is_none() {
        t_style.bold = Some(true);
    }
    if t_style.font_size.is_none() {
        t_style.font_size = Some(match lvl {
            1 => 20.0,
            2 => 16.0,
            3 => 13.5,
            _ => 12.0,
        });
    }
    lvl
}

fn collect_inline_runs(
    node: Node<'_, '_>,
    inherited: &TextStyle,
    styles: &HashMap<String, OdfStyleDef>,
    out: &mut Vec<Run>,
) {
    for child in node.children() {
        if child.is_text() {
            let txt = child.text().unwrap_or("");
            if !txt.is_empty() {
                out.push(make_run(txt.to_string(), inherited.clone()));
            }
            continue;
        }
        if !child.is_element() {
            continue;
        }
        match child.tag_name().name() {
            "s" => {
                let count = attr_local(child, "c")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(1)
                    .min(256);
                if count > 0 {
                    out.push(make_run(" ".repeat(count), inherited.clone()));
                }
            }
            "tab" => out.push(make_run("\t".to_string(), inherited.clone())),
            "line-break" => out.push(make_run("\n".to_string(), inherited.clone())),
            "frame" => {
                for frame_child in child.children().filter(|c| c.is_element()) {
                    if frame_child.tag_name().name() == "text-box" {
                        collect_inline_runs(frame_child, inherited, styles, out);
                    }
                }
            }
            "span" | "a" => {
                let mut next = inherited.clone();
                if let Some(sname) = attr_local(child, "style-name") {
                    let (_p, span_style, _bb) = resolve_style(Some(sname), styles);
                    next.merge_from(&span_style);
                }
                collect_inline_runs(child, &next, styles, out);
            }
            "p" | "h" => {
                if !out.is_empty() && !out.last().is_some_and(|r| r.text.ends_with('\n')) {
                    out.push(make_run("\n".to_string(), inherited.clone()));
                }
                let mut next = inherited.clone();
                let (_p, mut nested_style, _bb) =
                    resolve_style(attr_local(child, "style-name"), styles);
                if child.tag_name().name() == "h" {
                    apply_heading_text_defaults(child, &mut nested_style);
                }
                next.merge_from(&nested_style);
                collect_inline_runs(child, &next, styles, out);
            }
            _ => collect_inline_runs(child, inherited, styles, out),
        }
    }
}

fn parse_paragraph_node(
    node: Node<'_, '_>,
    is_heading: bool,
    styles: &HashMap<String, OdfStyleDef>,
) -> (Paragraph, bool) {
    let style_name = attr_local(node, "style-name");
    let (mut p_style, mut t_style, break_before_page) = resolve_style(style_name, styles);

    if is_heading {
        p_style.heading_level = Some(apply_heading_text_defaults(node, &mut t_style));
    }

    let mut runs = Vec::new();
    collect_inline_runs(node, &t_style, styles, &mut runs);
    if runs.is_empty() {
        runs.push(make_run(String::new(), t_style));
    }
    (make_paragraph(p_style, runs), break_before_page)
}

fn make_list_level_style(kind: ListKind) -> ListLevelStyle {
    ListLevelStyle {
        kind,
        numbering_pattern: None,
        full_numbering: false,
        marker_text: None,
        marker_style: None,
    }
}

fn resolve_list_level_kind(
    style_name: Option<&str>,
    level: u32,
    list_styles: &ListStylesMap,
) -> Option<ListKind> {
    let levels = style_name.and_then(|sname| list_styles.get(sname))?;
    let odf_level = level + 1;
    levels
        .get(&odf_level)
        .copied()
        .or_else(|| levels.get(&1).copied())
        .or_else(|| levels.values().next().copied())
}

fn collect_list_items(
    list_node: Node<'_, '_>,
    level: u32,
    inherited_style: Option<&str>,
    styles: &HashMap<String, OdfStyleDef>,
    list_styles: &ListStylesMap,
    items: &mut Vec<ListItem>,
    level_styles: &mut BTreeMap<u32, ListLevelStyle>,
) {
    let explicit_style = attr_local(list_node, "style-name");
    let active_style = explicit_style.or(inherited_style);
    if let Some(kind) = resolve_list_level_kind(active_style, level, list_styles) {
        if explicit_style.is_some() {
            level_styles.insert(level, make_list_level_style(kind));
        } else {
            level_styles
                .entry(level)
                .or_insert_with(|| make_list_level_style(kind));
        }
    }

    for child in list_node.children().filter(|c| c.is_element()) {
        if child.tag_name().name() != "list-item" {
            continue;
        }
        let mut paras = Vec::new();
        for item_child in child.children().filter(|c| c.is_element()) {
            match item_child.tag_name().name() {
                "p" | "h" => {
                    let (para, _bb) = parse_paragraph_node(
                        item_child,
                        item_child.tag_name().name() == "h",
                        styles,
                    );
                    paras.push(para);
                }
                "list" => {
                    if !paras.is_empty() {
                        items.push(ListItem {
                            content: std::mem::take(&mut paras),
                            level,
                            start_at: None,
                        });
                    }
                    collect_list_items(
                        item_child,
                        (level + 1).min(8),
                        active_style,
                        styles,
                        list_styles,
                        items,
                        level_styles,
                    );
                }
                _ => {}
            }
        }
        if !paras.is_empty() {
            items.push(ListItem {
                content: paras,
                level,
                start_at: None,
            });
        }
    }
}

fn build_grid_border() -> CellBorder {
    let side = BorderSide {
        width: 0.5,
        color: Color::new(200, 204, 212),
        style: BorderLineStyle::Solid,
        join: Default::default(),
        cap: Default::default(),
    };
    CellBorder {
        top: Some(side.clone()),
        bottom: Some(side.clone()),
        left: Some(side.clone()),
        right: Some(side),
    }
}

fn parse_odt_table(
    tbl_node: Node<'_, '_>,
    styles: &HashMap<String, OdfStyleDef>,
    list_styles: &ListStylesMap,
    entries: &HashMap<String, Vec<u8>>,
    warnings: &mut Vec<String>,
) -> Table {
    let mut rows = Vec::new();
    let mut max_cols = 0usize;
    let mut header_count = 0usize;
    let cell_border = build_grid_border();
    let mut active_rowspans: Vec<usize> = Vec::new();

    let mut parse_row = |tr: Node<'_, '_>, is_header: bool| {
        let mut cells = Vec::new();
        let mut col_cursor = 0usize;
        let mut covered_by_colspan = 0usize;
        let mut next_rowspans: Vec<(usize, u32, u32)> = Vec::new();

        for cell_node in tr.children().filter(|c| c.is_element()) {
            let tag = cell_node.tag_name().name();
            if tag != "table-cell" && tag != "covered-table-cell" {
                continue;
            }
            let repeat = attr_local(cell_node, "number-columns-repeated")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(1)
                .clamp(1, 32);

            if tag == "covered-table-cell" {
                for _ in 0..repeat {
                    let covered_by_rowspan =
                        active_rowspans.get(col_cursor).copied().unwrap_or(0) > 0;
                    if covered_by_colspan > 0 {
                        covered_by_colspan -= 1;
                    } else if !covered_by_rowspan {
                        // Orphan covered-table-cell without an active span: preserve grid position.
                        cells.push(TableCell {
                            content: Vec::new(),
                            col_span: 1,
                            row_span: 1,
                            border: Some(cell_border.clone()),
                            padding: Some(Insets {
                                top: 4.0,
                                right: 6.0,
                                bottom: 4.0,
                                left: 6.0,
                            }),
                            ..TableCell::default()
                        });
                    }
                    col_cursor += 1;
                }
                continue;
            }

            let col_span = attr_local(cell_node, "number-columns-spanned")
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(1)
                .clamp(1, 64);
            let row_span = attr_local(cell_node, "number-rows-spanned")
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(1)
                .clamp(1, 256);

            let mut content = Vec::new();
            parse_flow_children(cell_node, styles, list_styles, entries, &mut content, warnings);
            for _ in 0..repeat {
                cells.push(TableCell {
                    content: content.clone(),
                    col_span,
                    row_span,
                    border: Some(cell_border.clone()),
                    padding: Some(Insets {
                        top: 4.0,
                        right: 6.0,
                        bottom: 4.0,
                        left: 6.0,
                    }),
                    ..TableCell::default()
                });
                if row_span > 1 {
                    next_rowspans.push((col_cursor, col_span, row_span - 1));
                }
                covered_by_colspan = (col_span as usize).saturating_sub(1);
                col_cursor += 1;
            }
        }
        for rem in active_rowspans.iter_mut() {
            if *rem > 0 {
                *rem -= 1;
            }
        }
        for (start_col, span_w, rem_rows) in next_rowspans {
            let needed_len = start_col + span_w as usize;
            if active_rowspans.len() < needed_len {
                active_rowspans.resize(needed_len, 0);
            }
            for slot in active_rowspans.iter_mut().take(needed_len).skip(start_col) {
                *slot = (*slot).max(rem_rows as usize);
            }
        }
        if !cells.is_empty() {
            max_cols = max_cols.max(col_cursor);
            if is_header {
                header_count += 1;
            }
            rows.push(TableRow {
                cells,
                height: None,
                minimum_height: None,
                cant_split: false,
            });
        }
    };

    for child in tbl_node.children().filter(|c| c.is_element()) {
        match child.tag_name().name() {
            "table-header-rows" | "table-row-group" | "table-rows" => {
                let is_hdr = child.tag_name().name() == "table-header-rows";
                for tr in child.children().filter(|c| c.is_element() && c.tag_name().name() == "table-row") {
                    parse_row(tr, is_hdr);
                }
            }
            "table-row" => parse_row(child, false),
            _ => {}
        }
    }

    Table {
        rows,
        column_widths: if max_cols > 0 { vec![450.0 / (max_cols as f64); max_cols] } else { vec![] },
        header_row_count: header_count,
        ..Table::default()
    }
}

fn try_extract_image(
    frame_node: Node<'_, '_>,
    entries: &HashMap<String, Vec<u8>>,
    warnings: &mut Vec<String>,
) -> Option<ImageData> {
    let img_node = frame_node
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "image")?;
    let href = attr_local(img_node, "href")?;
    let clean = normalize_zip_path(href)?;
    let bytes = entries.get(&clean)?;
    let Some(format) = detect_image_format(&clean, bytes) else {
        warnings.push(format!("Skipped unsupported embedded ODF image format: {clean}"));
        return None;
    };
    Some(ImageData {
        data: bytes.clone(),
        rotation_deg: None,
        flip_h: false,
        flip_v: false,
        format,
        width: attr_local(frame_node, "width").and_then(parse_length_pt),
        height: attr_local(frame_node, "height").and_then(parse_length_pt),
        crop: None,
        stroke: None,
        stroke_outline: None,
        alignment: None,
        clip_shape: None,
        fill_rect: None,
        shadow: None,
        paragraph_spacing: None,
        paragraph_indent: None,
    })
}

fn parse_flow_children(
    parent: Node<'_, '_>,
    styles: &HashMap<String, OdfStyleDef>,
    list_styles: &ListStylesMap,
    entries: &HashMap<String, Vec<u8>>,
    blocks: &mut Vec<Block>,
    warnings: &mut Vec<String>,
) {
    for child in parent.children().filter(|c| c.is_element()) {
        match child.tag_name().name() {
            "h" => {
                let (para, break_before_page) = parse_paragraph_node(child, true, styles);
                if break_before_page && !blocks.is_empty() {
                    blocks.push(Block::PageBreak);
                }
                blocks.push(Block::Paragraph(para));
            }
            "p" => {
                let (para, break_before_page) = parse_paragraph_node(child, false, styles);
                if break_before_page && !blocks.is_empty() {
                    blocks.push(Block::PageBreak);
                }
                let has_text = para.runs.iter().any(|r| !r.text.is_empty());
                let mut frame_images = Vec::new();
                for frame in child
                    .descendants()
                    .filter(|c| c.is_element() && c.tag_name().name() == "frame")
                {
                    if let Some(img) = try_extract_image(frame, entries, warnings) {
                        frame_images.push(img);
                    }
                }
                if !has_text && !frame_images.is_empty() {
                    // Image-only paragraph: emit images without extra spacer paragraph.
                    for img in frame_images {
                        blocks.push(Block::Image(img));
                    }
                } else if !has_text && break_before_page {
                    // Page-break-only paragraph already emitted Block::PageBreak above.
                } else {
                    // Preserve empty text paragraphs for vertical spacing; emit any inline frames after.
                    blocks.push(Block::Paragraph(para));
                    for img in frame_images {
                        blocks.push(Block::Image(img));
                    }
                }
            }
            "list" => {
                let root_style = attr_local(child, "style-name");
                let mut level_styles = BTreeMap::new();
                if let Some(levels) = root_style.and_then(|sname| list_styles.get(sname)) {
                    for (&odf_level, &lvl_kind) in levels {
                        if odf_level >= 1 {
                            level_styles.insert(odf_level - 1, make_list_level_style(lvl_kind));
                        }
                    }
                }
                let mut items = Vec::new();
                collect_list_items(
                    child,
                    0,
                    root_style,
                    styles,
                    list_styles,
                    &mut items,
                    &mut level_styles,
                );
                if !items.is_empty() {
                    let kind = level_styles
                        .get(&0)
                        .map(|s| s.kind)
                        .or_else(|| resolve_list_level_kind(root_style, 0, list_styles))
                        .unwrap_or(ListKind::Unordered);
                    blocks.push(Block::List(List {
                        kind,
                        items,
                        level_styles,
                    }));
                }
            }
            "table" => {
                let tbl = parse_odt_table(child, styles, list_styles, entries, warnings);
                if !tbl.rows.is_empty() {
                    blocks.push(Block::Table(tbl));
                }
            }
            "frame" => {
                if let Some(img) = try_extract_image(child, entries, warnings) {
                    blocks.push(Block::Image(img));
                }
                if let Some(tb) = child.children().find(|c| c.is_element() && c.tag_name().name() == "text-box") {
                    parse_flow_children(tb, styles, list_styles, entries, blocks, warnings);
                }
            }
            "section" => parse_flow_children(child, styles, list_styles, entries, blocks, warnings),
            _ => {}
        }
    }
}

fn build_odt_document(
    content_doc: &XmlDoc<'_>,
    metadata: Metadata,
    styles: &HashMap<String, OdfStyleDef>,
    list_styles: &ListStylesMap,
    layout: &OdfPageLayout,
    entries: &HashMap<String, Vec<u8>>,
    warnings: &mut Vec<String>,
) -> Result<Document, String> {
    let text_root = content_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "text")
        .ok_or_else(|| "Missing <office:text> in ODT content.xml".to_string())?;

    let mut blocks = Vec::new();
    parse_flow_children(text_root, styles, list_styles, entries, &mut blocks, warnings);
    if blocks.is_empty() {
        blocks.push(Block::Paragraph(make_paragraph(
            ParagraphStyle::default(),
            vec![make_run(String::new(), TextStyle::default())],
        )));
    }

    Ok(Document {
        metadata,
        pages: vec![make_flow_page(
            PageSize {
                width: layout.width_pt,
                height: layout.height_pt,
            },
            layout.margins,
            blocks,
        )],
        styles: StyleSheet::default(),
    })
}

fn extract_cell_text(cell: Node<'_, '_>) -> String {
    let mut lines: Vec<String> = Vec::new();
    for p in cell.children().filter(|c| c.is_element() && c.tag_name().name() == "p") {
        let txt: String = p.descendants().filter(|d| d.is_text()).filter_map(|d| d.text()).collect();
        lines.push(txt);
    }
    let joined = lines.join("\n");
    if !joined.trim().is_empty() {
        return joined;
    }
    attr_local(cell, "string-value")
        .or_else(|| attr_local(cell, "value"))
        .or_else(|| attr_local(cell, "date-value"))
        .or_else(|| attr_local(cell, "boolean-value"))
        .or_else(|| attr_local(cell, "time-value"))
        .unwrap_or("")
        .to_string()
}

fn collect_ods_table_rows<'a>(tbl: Node<'a, 'a>, out: &mut Vec<Node<'a, 'a>>) {
    for child in tbl.children().filter(|c| c.is_element()) {
        match child.tag_name().name() {
            "table-row" => out.push(child),
            "table-header-rows" | "table-row-group" | "table-rows" => {
                collect_ods_table_rows(child, out);
            }
            _ => {}
        }
    }
}

fn build_ods_document(
    content_doc: &XmlDoc<'_>,
    metadata: Metadata,
    layout: &OdfPageLayout,
    warnings: &mut Vec<String>,
) -> Result<Document, String> {
    let spreadsheet = content_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "spreadsheet")
        .ok_or_else(|| "Missing <office:spreadsheet> in ODS content.xml".to_string())?;

    let mut pages = Vec::new();
    let cell_border = build_grid_border();
    let page_size = PageSize {
        width: layout.width_pt.max(792.0),
        height: layout.height_pt.clamp(540.0, 612.0),
    };
    let mut cumulative_cells: usize = 0;
    let mut cumulative_text_bytes: usize = 0;

    for tbl in spreadsheet
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "table")
    {
        let name = attr_local(tbl, "name").unwrap_or("Sheet").to_string();
        let mut grid_rows: Vec<Vec<String>> = Vec::new();
        let mut max_cols = 0usize;
        let mut pending_empty_rows = 0usize;
        let mut row_truncated_warned = false;
        let mut col_truncated_warned = false;

        let mut table_rows = Vec::new();
        collect_ods_table_rows(tbl, &mut table_rows);

        for tr in table_rows {
            let raw_row_repeat = attr_local(tr, "number-rows-repeated")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(1)
                .max(1);

            let mut row_vals: Vec<String> = Vec::new();
            let mut pending_empty_cols = 0usize;
            for cell in tr.children().filter(|n| n.is_element()) {
                let ctag = cell.tag_name().name();
                if ctag != "table-cell" && ctag != "covered-table-cell" {
                    continue;
                }
                let raw_col_repeat = attr_local(cell, "number-columns-repeated")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(1)
                    .max(1);
                let val = if ctag == "covered-table-cell" {
                    String::new()
                } else {
                    extract_cell_text(cell)
                };
                if val.is_empty() {
                    pending_empty_cols = pending_empty_cols.saturating_add(raw_col_repeat);
                    continue;
                }
                if row_vals.len().saturating_add(pending_empty_cols) >= MAX_ODS_COLS {
                    if !col_truncated_warned {
                        warnings.push(format!("Truncated sheet '{name}' columns at {MAX_ODS_COLS}."));
                        col_truncated_warned = true;
                    }
                    break;
                }
                let emit_empty_cols = pending_empty_cols;
                pending_empty_cols = 0;
                let avail_cols = MAX_ODS_COLS - row_vals.len() - emit_empty_cols;
                let emit_cols = raw_col_repeat.min(avail_cols);
                if raw_col_repeat > emit_cols && !col_truncated_warned {
                    warnings.push(format!("Truncated sheet '{name}' columns at {MAX_ODS_COLS}."));
                    col_truncated_warned = true;
                }

                let added_cells = emit_empty_cols + emit_cols;
                let added_bytes = emit_cols.saturating_mul(val.len());
                if cumulative_cells.saturating_add(added_cells) > MAX_ODS_TOTAL_CELLS
                    || cumulative_text_bytes.saturating_add(added_bytes) > MAX_ODS_TOTAL_TEXT_BYTES
                {
                    return Err("ODS spreadsheet exceeds cell/memory expansion limit".to_string());
                }
                cumulative_cells += added_cells;
                cumulative_text_bytes += added_bytes;
                row_vals.resize(row_vals.len() + emit_empty_cols, String::new());
                for _ in 0..emit_cols {
                    row_vals.push(val.clone());
                }
            }

            if row_vals.is_empty() {
                pending_empty_rows = pending_empty_rows.saturating_add(raw_row_repeat);
                continue;
            }

            let remaining_rows = MAX_ODS_ROWS.saturating_sub(grid_rows.len());
            if remaining_rows == 0 {
                if !row_truncated_warned {
                    warnings.push(format!("Truncated sheet '{name}' at {MAX_ODS_ROWS} rows."));
                }
                break;
            }
            if pending_empty_rows > remaining_rows {
                if !row_truncated_warned {
                    warnings.push(format!("Truncated sheet '{name}' at {MAX_ODS_ROWS} rows."));
                }
                break;
            }
            for _ in 0..pending_empty_rows {
                grid_rows.push(Vec::new());
            }
            pending_empty_rows = 0;

            let remaining_after_empty = MAX_ODS_ROWS.saturating_sub(grid_rows.len());
            let emit_rows = raw_row_repeat.min(remaining_after_empty);
            if raw_row_repeat > emit_rows && !row_truncated_warned {
                warnings.push(format!("Truncated sheet '{name}' at {MAX_ODS_ROWS} rows."));
                row_truncated_warned = true;
            }
            if emit_rows == 0 {
                break;
            }

            max_cols = max_cols.max(row_vals.len());
            let row_text_bytes: usize = row_vals.iter().map(String::len).sum();
            let extra_rows = emit_rows.saturating_sub(1);
            let extra_cells = extra_rows.saturating_mul(row_vals.len());
            let extra_bytes = extra_rows.saturating_mul(row_text_bytes);
            if cumulative_cells.saturating_add(extra_cells) > MAX_ODS_TOTAL_CELLS
                || cumulative_text_bytes.saturating_add(extra_bytes) > MAX_ODS_TOTAL_TEXT_BYTES
            {
                return Err("ODS spreadsheet exceeds cell/memory expansion limit".to_string());
            }
            cumulative_cells += extra_cells;
            cumulative_text_bytes += extra_bytes;

            for idx in 0..emit_rows {
                if idx + 1 == emit_rows {
                    grid_rows.push(std::mem::take(&mut row_vals));
                } else {
                    grid_rows.push(row_vals.clone());
                }
            }
            if raw_row_repeat > emit_rows {
                break;
            }
        }

        if max_cols == 0 {
            grid_rows.push(vec![String::new()]);
            max_cols = 1;
        }

        let padded_cells = grid_rows
            .iter()
            .fold(0usize, |acc, r| acc.saturating_add(max_cols.saturating_sub(r.len())));
        if cumulative_cells.saturating_add(padded_cells) > MAX_ODS_TOTAL_CELLS {
            return Err("ODS spreadsheet exceeds cell/memory expansion limit".to_string());
        }
        cumulative_cells += padded_cells;

        let ir_rows: Vec<TableRow> = grid_rows
            .into_iter()
            .enumerate()
            .map(|(r_idx, mut row)| {
                row.resize(max_cols, String::new());
                let cells = row
                    .into_iter()
                    .map(|val| TableCell {
                        content: vec![Block::Paragraph(make_paragraph(
                            ParagraphStyle::default(),
                            vec![make_run(
                                val,
                                TextStyle {
                                    font_size: Some(9.5),
                                    bold: if r_idx == 0 { Some(true) } else { None },
                                    ..TextStyle::default()
                                },
                            )],
                        ))],
                        border: Some(cell_border.clone()),
                        background: if r_idx == 0 {
                            Some(Color::new(241, 245, 249))
                        } else {
                            None
                        },
                        padding: Some(Insets {
                            top: 3.0,
                            right: 5.0,
                            bottom: 3.0,
                            left: 5.0,
                        }),
                        ..TableCell::default()
                    })
                    .collect();
                TableRow {
                    cells,
                    height: None,
                    minimum_height: Some(16.0),
                    cant_split: false,
                }
            })
            .collect();

        let usable_w = (page_size.width - layout.margins.left - layout.margins.right).max(200.0);
        let col_w = (usable_w / (max_cols as f64)).clamp(48.0, 180.0);

        pages.push(Page::Sheet(SheetPage {
            name,
            size: page_size,
            margins: layout.margins,
            table: Table {
                rows: ir_rows,
                column_widths: vec![col_w; max_cols],
                header_row_count: 1,
                prints_gridlines: true,
                ..Table::default()
            },
            header: None,
            footer: None,
            charts: Vec::new(),
            images: Vec::new(),
            text_boxes: Vec::new(),
            shapes: Vec::new(),
        }));
    }

    if pages.is_empty() {
        return Err("No sheets found inside ODS spreadsheet".to_string());
    }

    Ok(Document {
        metadata,
        pages,
        styles: StyleSheet::default(),
    })
}

fn build_odp_document(
    content_doc: &XmlDoc<'_>,
    metadata: Metadata,
    styles: &HashMap<String, OdfStyleDef>,
    list_styles: &ListStylesMap,
    layout: &OdfPageLayout,
    entries: &HashMap<String, Vec<u8>>,
    warnings: &mut Vec<String>,
) -> Result<Document, String> {
    let pres = content_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "presentation")
        .ok_or_else(|| "Missing <office:presentation> in ODP content.xml".to_string())?;

    let slide_size = PageSize {
        width: if layout.width_pt > 100.0 { layout.width_pt } else { 720.0 },
        height: if layout.height_pt > 100.0 { layout.height_pt } else { 405.0 },
    };

    let mut pages = Vec::new();
    for draw_page in pres
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "page")
    {
        let mut elements = Vec::new();
        for frame in draw_page
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "frame")
        {
            let x = attr_local(frame, "x").and_then(parse_signed_length_pt).unwrap_or(36.0);
            let y = attr_local(frame, "y").and_then(parse_signed_length_pt).unwrap_or(36.0);
            let width = attr_local(frame, "width")
                .and_then(parse_length_pt)
                .unwrap_or((slide_size.width - 72.0).max(120.0));
            let height = attr_local(frame, "height")
                .and_then(parse_length_pt)
                .unwrap_or(120.0);

            if let Some(img) = try_extract_image(frame, entries, warnings) {
                elements.push(FixedElement {
                    x,
                    y,
                    width,
                    height,
                    kind: FixedElementKind::Image(img),
                });
            } else if let Some(tb) = frame
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == "text-box")
            {
                let mut content = Vec::new();
                parse_flow_children(tb, styles, list_styles, entries, &mut content, warnings);
                if !content.is_empty() {
                    elements.push(FixedElement {
                        x,
                        y,
                        width,
                        height,
                        kind: FixedElementKind::TextBox(TextBoxData {
                            content,
                            padding: Insets {
                                top: 4.0,
                                right: 6.0,
                                bottom: 4.0,
                                left: 6.0,
                            },
                            vertical_align: TextBoxVerticalAlign::Top,
                            fill: None,
                            opacity: None,
                            stroke: None,
                            shape_kind: None,
                            no_wrap: false,
                            auto_fit: false,
                            text_rotation_deg: None,
                            shape_rotation_deg: None,
                        }),
                    });
                }
            } else if let Some(tbl_node) = frame
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == "table")
            {
                let tbl = parse_odt_table(tbl_node, styles, list_styles, entries, warnings);
                if !tbl.rows.is_empty() {
                    elements.push(FixedElement {
                        x,
                        y,
                        width,
                        height,
                        kind: FixedElementKind::Table(tbl),
                    });
                }
            }
        }

        pages.push(Page::Fixed(FixedPage {
            size: slide_size,
            elements,
            background_color: None,
            background_gradient: None,
            links: Vec::new(),
        }));
    }

    if pages.is_empty() {
        return Err("No slides found inside ODP presentation".to_string());
    }

    Ok(Document {
        metadata,
        pages,
        styles: StyleSheet::default(),
    })
}

#[allow(dead_code)]
pub fn convert_odf_to_pdf(
    bytes: &[u8],
    format: OdfFormat,
) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
    convert_odf_to_pdf_with_fonts(bytes, format, &[])
}

pub(crate) fn parse_odf_document(
    bytes: &[u8],
    format: OdfFormat,
) -> Result<(Document, Vec<ConvertWarning>), String> {
    let entries = read_zip_entries_bounded(bytes)?;
    let content_bytes = entries
        .get("content.xml")
        .ok_or_else(|| "Invalid ODF archive: missing content.xml".to_string())?;
    let content_xml = std::str::from_utf8(content_bytes)
        .map_err(|_| "ODF content.xml is not valid UTF-8".to_string())?;
    let content_doc = XmlDoc::parse(content_xml)
        .map_err(|e| format!("Failed parsing ODF content.xml: {e}"))?;

    let mut styles = HashMap::new();
    let mut list_styles = HashMap::new();
    let mut layout = match format {
        OdfFormat::Odp => OdfPageLayout {
            width_pt: 720.0,
            height_pt: 405.0,
            margins: Margins::default(),
        },
        _ => OdfPageLayout::default(),
    };

    if let Some(styles_bytes) = entries.get("styles.xml") {
        if let Ok(styles_xml) = std::str::from_utf8(styles_bytes) {
            if let Ok(styles_doc) = XmlDoc::parse(styles_xml) {
                collect_styles_from_xml(&styles_doc, &mut styles, &mut list_styles, &mut layout);
            }
        }
    }
    collect_styles_from_xml(&content_doc, &mut styles, &mut list_styles, &mut layout);

    let metadata = parse_metadata(&entries);
    let mut raw_warnings = Vec::new();
    let format_label = match format {
        OdfFormat::Odt => "ODT",
        OdfFormat::Ods => "ODS",
        OdfFormat::Odp => "ODP",
    };

    let doc = match format {
        OdfFormat::Odt => build_odt_document(
            &content_doc,
            metadata,
            &styles,
            &list_styles,
            &layout,
            &entries,
            &mut raw_warnings,
        )?,
        OdfFormat::Ods => build_ods_document(&content_doc, metadata, &layout, &mut raw_warnings)?,
        OdfFormat::Odp => build_odp_document(
            &content_doc,
            metadata,
            &styles,
            &list_styles,
            &layout,
            &entries,
            &mut raw_warnings,
        )?,
    };

    let warnings = raw_warnings
        .into_iter()
        .map(|element| ConvertWarning::UnsupportedElement {
            format: format_label.to_string(),
            element,
        })
        .collect();
    Ok((doc, warnings))
}

pub fn convert_odf_to_pdf_with_fonts(
    bytes: &[u8],
    format: OdfFormat,
    font_bytes: &[Vec<u8>],
) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
    let (doc, warnings) = parse_odf_document(bytes, format)?;
    let pdf = crate::render_document_with_fonts(&doc, font_bytes)?;
    Ok((pdf, warnings))
}
