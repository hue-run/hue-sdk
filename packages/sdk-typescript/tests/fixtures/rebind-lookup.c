/* Test double for getaddrinfo: one hostname can change address after a flag file
 * appears, and another hostname always answers one address. Other names pass through. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <netdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <sys/socket.h>

static int (*real_getaddrinfo)(const char *, const char *, const struct addrinfo *,
                               struct addrinfo **) = 0;

static int forward_ip(const char *ip, const char *service, const struct addrinfo *hints,
                      struct addrinfo **res) {
  struct addrinfo hint;
  memset(&hint, 0, sizeof(hint));
  if (hints) hint = *hints;
  hint.ai_family = AF_INET;
  if (!hint.ai_socktype) hint.ai_socktype = SOCK_STREAM;
  return real_getaddrinfo(ip, service, &hint, res);
}

int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints,
                struct addrinfo **res) {
  if (!real_getaddrinfo)
    real_getaddrinfo = dlsym(RTLD_NEXT, "getaddrinfo");
  const char *always_host = getenv("REBIND_ALWAYS_HOST");
  const char *always_ip = getenv("REBIND_ALWAYS_IP");
  if (always_host && always_ip && node && strcmp(node, always_host) == 0)
    return forward_ip(always_ip, service, hints, res);
  const char *host = getenv("REBIND_HOST");
  if (host && node && strcmp(node, host) == 0) {
    const char *flag = getenv("REBIND_FLAG");
    const char *first = getenv("REBIND_FIRST");
    const char *rest = getenv("REBIND_REST");
    const char *ip = (flag && access(flag, F_OK) == 0) ? rest : first;
    if (!ip) ip = "127.0.0.1";
    return forward_ip(ip, service, hints, res);
  }
  return real_getaddrinfo(node, service, hints, res);
}
