/*
 * Non-variadic snprintf wrappers for FPC wasm32-wasip1.
 * Avoids FPC wasm32 C-varargs codegen internal error (2021091801) and
 * avoids external 'libc' module imports while preserving exact C snprintf behavior.
 */

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

size_t d2df_snprintf_lit(char *buf, size_t bufsize, const char *lit) {
    int n = snprintf(buf, bufsize, "%s", lit ? lit : "");
    return (n < 0) ? 0 : (size_t)n;
}

size_t d2df_snprintf_i32(char *buf, size_t bufsize, const char *fmt, int32_t v) {
    int n = snprintf(buf, bufsize, fmt, v);
    return (n < 0) ? 0 : (size_t)n;
}

size_t d2df_snprintf_u32(char *buf, size_t bufsize, const char *fmt, uint32_t v) {
    int n = snprintf(buf, bufsize, fmt, v);
    return (n < 0) ? 0 : (size_t)n;
}

size_t d2df_snprintf_str(char *buf, size_t bufsize, const char *fmt, const char *v) {
    int n = snprintf(buf, bufsize, fmt, v ? v : "(null)");
    return (n < 0) ? 0 : (size_t)n;
}

size_t d2df_snprintf_chr(char *buf, size_t bufsize, const char *fmt, int32_t v) {
    int n = snprintf(buf, bufsize, fmt, (int)v);
    return (n < 0) ? 0 : (size_t)n;
}

size_t d2df_snprintf_f64(char *buf, size_t bufsize, const char *fmt, double v) {
    int n = snprintf(buf, bufsize, fmt, v);
    return (n < 0) ? 0 : (size_t)n;
}

/*
 * Dedicated static buffer for Binaryen Asyncify stack save/restore.
 * Available immediately after WebAssembly.instantiate (before _start).
 */
#define D2DF_ASYNCIFY_BUF_SIZE (64 * 1024)
static _Alignas(16) uint8_t d2df_asyncify_buf[D2DF_ASYNCIFY_BUF_SIZE];

__attribute__((export_name("d2df_asyncify_buf_ptr")))
uint32_t d2df_asyncify_buf_ptr(void) {
    return (uint32_t)(uintptr_t)d2df_asyncify_buf;
}

__attribute__((export_name("d2df_asyncify_buf_size")))
uint32_t d2df_asyncify_buf_size(void) {
    return (uint32_t)D2DF_ASYNCIFY_BUF_SIZE;
}

/*
 * Workaround for upstream FPC 3.3.1 WASI RTL bug in rtl/wasi/sysutils.pp:
 * MaybeUpdateLastOSError(err: LongInt): LongInt stores LastOSError when err <> 0
 * but returns 0 instead of err, causing FileGetAttr/FileOpen/DeleteFile/etc.
 * to treat ENOENT and other WASI errors as success.
 * Linked via wasm-ld --wrap=SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT.
 */
extern int32_t d2df_real_maybe_update_last_os_error(int32_t err)
    __asm__("__real_SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT");

int32_t d2df_wrap_maybe_update_last_os_error(int32_t err)
    __asm__("__wrap_SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT");

int32_t d2df_wrap_maybe_update_last_os_error(int32_t err) {
    d2df_real_maybe_update_last_os_error(err);
    return err;
}


