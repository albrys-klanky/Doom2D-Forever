#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    int32_t sum;
    int32_t len;
} PocResult;

int32_t poc_c_sum_and_alloc(const int32_t *values, int32_t count) {
    if (!values || count <= 0) {
        return 0;
    }
    int32_t *copy = (int32_t *)malloc((size_t)count * sizeof(int32_t));
    if (!copy) {
        return -1;
    }
    memcpy(copy, values, (size_t)count * sizeof(int32_t));
    int32_t *grown = (int32_t *)realloc(copy, (size_t)(count + 1) * sizeof(int32_t));
    if (!grown) {
        free(copy);
        return -2;
    }
    grown[count] = 42;
    int32_t total = 0;
    for (int32_t i = 0; i <= count; ++i) {
        total += grown[i];
    }
    free(grown);
    return total;
}

int32_t poc_c_strlen(const char *s) {
    if (!s) return 0;
    return (int32_t)strlen(s);
}
