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
