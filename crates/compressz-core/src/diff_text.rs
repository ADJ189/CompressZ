use core::slice;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiffOp {
    pub op: u32, // 0 = Equal, 1 = Delete (from A), 2 = Insert (from B)
    pub a_line: u32,
    pub b_line: u32,
}

fn compute_lcs_dp(a: &[&[u8]], b: &[&[u8]], prefix: usize, suffix: usize, ops: &mut Vec<DiffOp>) {
    let n = a.len();
    let m = b.len();
    if n == 0 && m == 0 {
        return;
    }
    if n == 0 {
        for j in 0..m {
            ops.push(DiffOp {
                op: 2,
                a_line: (prefix) as u32,
                b_line: (prefix + j) as u32,
            });
        }
        return;
    }
    if m == 0 {
        for i in 0..n {
            ops.push(DiffOp {
                op: 1,
                a_line: (prefix + i) as u32,
                b_line: (prefix) as u32,
            });
        }
        return;
    }

    // Bounded classic DP over trimmed middle slice. Shared `DIFF_LCS_MAX_CELLS = 2_500_000`
    // cap matches the TypeScript fallback in `structuredData.ts` (~10 MB for a u32/Uint32Array
    // DP table, vs ~25 MB at 6,250,000 cells) so both backends emit identical diff operations.
    const DIFF_LCS_MAX_CELLS: usize = 2_500_000;
    if n.saturating_mul(m) > DIFF_LCS_MAX_CELLS {
        for i in 0..n {
            ops.push(DiffOp {
                op: 1,
                a_line: (prefix + i) as u32,
                b_line: prefix as u32,
            });
        }
        for j in 0..m {
            ops.push(DiffOp {
                op: 2,
                a_line: (prefix + n) as u32,
                b_line: (prefix + j) as u32,
            });
        }
        let _ = suffix;
        return;
    }

    let stride = m + 1;
    let mut dp = vec![0_u32; (n + 1) * stride];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * stride + j] = if a[i] == b[j] {
                dp[(i + 1) * stride + (j + 1)] + 1
            } else {
                dp[(i + 1) * stride + j].max(dp[i * stride + (j + 1)])
            };
        }
    }

    let mut i = 0_usize;
    let mut j = 0_usize;
    while i < n && j < m {
        if a[i] == b[j] {
            ops.push(DiffOp {
                op: 0,
                a_line: (prefix + i) as u32,
                b_line: (prefix + j) as u32,
            });
            i += 1;
            j += 1;
        } else if dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)] {
            ops.push(DiffOp {
                op: 1,
                a_line: (prefix + i) as u32,
                b_line: (prefix + j) as u32,
            });
            i += 1;
        } else {
            ops.push(DiffOp {
                op: 2,
                a_line: (prefix + i) as u32,
                b_line: (prefix + j) as u32,
            });
            j += 1;
        }
    }
    while i < n {
        ops.push(DiffOp {
            op: 1,
            a_line: (prefix + i) as u32,
            b_line: (prefix + j) as u32,
        });
        i += 1;
    }
    while j < m {
        ops.push(DiffOp {
            op: 2,
            a_line: (prefix + n) as u32,
            b_line: (prefix + j) as u32,
        });
        j += 1;
    }
}

fn split_lines(bytes: &[u8]) -> Vec<&[u8]> {
    if bytes.is_empty() {
        return Vec::new();
    }
    bytes
        .split(|&b| b == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .collect()
}

/// Compute line-by-line diff opcodes between two normalized UTF-8 documents.
pub fn diff_lines_slice(a_bytes: &[u8], b_bytes: &[u8]) -> Vec<DiffOp> {
    let a = split_lines(a_bytes);
    let b = split_lines(b_bytes);

    let mut prefix = 0_usize;
    let min_len = a.len().min(b.len());
    while prefix < min_len && a[prefix] == b[prefix] {
        prefix += 1;
    }

    let mut suffix = 0_usize;
    while suffix + prefix < min_len
        && a[a.len() - 1 - suffix] == b[b.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let mut ops = Vec::with_capacity(a.len() + b.len());
    for i in 0..prefix {
        ops.push(DiffOp {
            op: 0,
            a_line: i as u32,
            b_line: i as u32,
        });
    }

    let a_mid = &a[prefix..(a.len() - suffix)];
    let b_mid = &b[prefix..(b.len() - suffix)];
    compute_lcs_dp(a_mid, b_mid, prefix, suffix, &mut ops);

    let a_tail_start = a.len() - suffix;
    let b_tail_start = b.len() - suffix;
    for s in 0..suffix {
        ops.push(DiffOp {
            op: 0,
            a_line: (a_tail_start + s) as u32,
            b_line: (b_tail_start + s) as u32,
        });
    }

    ops
}

/// Compute line diff returning packed little-endian `u32` buffer:
/// `[count: u32, (op: u32, a_line: u32, b_line: u32) * count]`.
///
/// # Safety
/// Pointers must cover their declared lengths; `out_len_ptr` is non-null.
#[no_mangle]
pub unsafe extern "C" fn cz_diff_lines(
    a_ptr: *const u8,
    a_len: usize,
    b_ptr: *const u8,
    b_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if out_len_ptr.is_null() {
        return core::ptr::null_mut();
    }
    let a = if a_ptr.is_null() || a_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(a_ptr, a_len) }
    };
    let b = if b_ptr.is_null() || b_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(b_ptr, b_len) }
    };

    let ops = diff_lines_slice(a, b);
    let count = u32::try_from(ops.len()).unwrap_or(0);
    let total_bytes = 4 + (count as usize) * 12;
    let ptr = compressz_ffi::alloc_bytes(total_bytes);
    if ptr.is_null() {
        unsafe { *out_len_ptr = 0 };
        return core::ptr::null_mut();
    }
    let mut buf = Vec::with_capacity(total_bytes);
    buf.extend_from_slice(&count.to_le_bytes());
    for op in ops.into_iter().take(count as usize) {
        buf.extend_from_slice(&op.op.to_le_bytes());
        buf.extend_from_slice(&op.a_line.to_le_bytes());
        buf.extend_from_slice(&op.b_line.to_le_bytes());
    }
    unsafe {
        core::ptr::copy_nonoverlapping(buf.as_ptr(), ptr, buf.len());
        *out_len_ptr = u32::try_from(buf.len()).unwrap_or(0);
    }
    ptr
}
