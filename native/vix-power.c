/* Win64 Workstation 26 read-only local power query.
 * ABI: https://github.com/vmware/open-vm-tools/blob/master/open-vm-tools/lib/include/vix.h
 */
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincrypt.h>
#include <wintrust.h>
#include <softpub.h>
#include <stdint.h>
#include <stdio.h>
#include <wchar.h>
#include <string.h>
enum { CURRENT = -1, WORKSTATION = 3, JOB_HANDLE = 3010, VMX_FILE = 103, POWER_FLAGS = 129 };
enum { OFF = 0x2, ON = 0x8, SUSPENDED = 0x20, TOOLS = 0x40, PAUSED = 0x200 };
_Static_assert(sizeof(void *) == 8, "The VIX provider requires x64 Windows");
static const wchar_t *const files[] = {
    L"vmcli.exe", L"libcrypto-3-x64.dll", L"libssl-3-x64.dll", L"zlib1.dll", L"libxml2.dll", L"vix.dll"
};
enum { FILE_COUNT = sizeof(files) / sizeof(files[0]) };

typedef uint64_t Error;
typedef int Handle;
typedef void Event(Handle, int, Handle, void *);
static Handle (*connect_host)(int,int,const char *,int,const char *,const char *,int,Handle,Event *,void *);
static Handle (*open_vm)(Handle,const char *,int,Handle,Event *,void *);
static Error (*wait_for_job)(Handle,int,...);
static Error (*properties)(Handle,int,...);
static void (*free_buffer)(void *);
static void (*release)(Handle);
static void (*disconnect_host)(Handle);

static const char *classify(unsigned flags) {
    switch (flags) {
        case ON: case ON|TOOLS: return "running";
        case PAUSED: case PAUSED|TOOLS: case PAUSED|ON: case PAUSED|ON|TOOLS: return "paused";
        case OFF: return "powered_off";
        case SUSPENDED: return "suspended";
        default: return NULL;
    }
}
static int self_test(void) {
    for (unsigned flags = 0; flags < 0x1000; flags++) {
        const char *state = classify(flags);
        switch (flags) {
            case 8: case 72: if (!state || strcmp(state, "running")) return 1; break;
            case 512: case 520: case 576: case 584: if (!state || strcmp(state, "paused")) return 1; break;
            case 2: if (!state || strcmp(state, "powered_off")) return 1; break;
            case 32: if (!state || strcmp(state, "suspended")) return 1; break;
            default: if (state) return 1;
        }
    }
    if (classify(0xffff0008u)) return 1;
    puts("{\"tested\":4097}");
    return 0;
}

/* The publisher must be the primary signer of the verified file, not a timestamp signer. */
static int publisher_matches(HANDLE state) {
    CRYPT_PROVIDER_DATA *provider = WTHelperProvDataFromStateData(state);
    CRYPT_PROVIDER_SGNR *signer = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : NULL;
    CRYPT_PROVIDER_CERT *leaf = signer ? WTHelperGetProvCertFromChain(signer, 0) : NULL;
    if (!leaf || !leaf->pCert) return 0;
    wchar_t cn[128] = {0}, org[128] = {0};
    DWORD n = CertGetNameStringW(leaf->pCert, CERT_NAME_ATTR_TYPE, 0, szOID_COMMON_NAME, cn, 128);
    DWORD m = CertGetNameStringW(leaf->pCert, CERT_NAME_ATTR_TYPE, 0, szOID_ORGANIZATION_NAME, org, 128);
    if (n <= 1 || m <= 1 || n != wcslen(cn) + 1 || m != wcslen(org) + 1 || wcscmp(cn, org)) return 0;
    return !wcscmp(org, L"Broadcom Inc") || !wcscmp(org, L"VMware, Inc.");
}
static int trusted(const wchar_t *library, HANDLE file) {
    WINTRUST_FILE_INFO info = {0};
    info.cbStruct = sizeof(info);
    info.pcwszFilePath = library;
    info.hFile = file;
    WINTRUST_DATA policy = {0};
    policy.cbStruct = sizeof(policy);
    policy.dwUIChoice = WTD_UI_NONE;
    policy.fdwRevocationChecks = WTD_REVOKE_NONE;
    policy.dwUnionChoice = WTD_CHOICE_FILE;
    policy.pFile = &info;
    policy.dwStateAction = WTD_STATEACTION_VERIFY;
    policy.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE;
    GUID verify = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    LONG result = WinVerifyTrust(INVALID_HANDLE_VALUE, &verify, &policy);
    int ok = result == ERROR_SUCCESS && publisher_matches(policy.hWVTStateData);
    policy.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(INVALID_HANDLE_VALUE, &verify, &policy);
    return ok;
}
static int import_api(HMODULE module) {
#define BIND(slot, name) do { FARPROC p = GetProcAddress(module, name); \
    if (!p) { return 0; } memcpy(&slot, &p, sizeof(slot)); } while (0)
    BIND(connect_host, "VixHost_Connect");
    BIND(open_vm, "VixHost_OpenVM");
    BIND(wait_for_job, "VixJob_Wait");
    BIND(properties, "Vix_GetProperties");
    BIND(free_buffer, "Vix_FreeBuffer");
    BIND(release, "Vix_ReleaseHandle");
    BIND(disconnect_host, "VixHost_Disconnect");
    return 1;
#undef BIND
}
static Error resolve_job(Handle job, Handle *result) {
    if (!job) return 1000;
    Error error = wait_for_job(job, JOB_HANDLE, result, 0);
    release(job);
    return error ? error : (*result ? 0 : 1000);
}
static int read_state(const char *vmx) {
    Handle host = 0, vm = 0;
    char *path = NULL;
    int flags = 0;
    Error error = resolve_job(connect_host(CURRENT, WORKSTATION, NULL, 0, NULL, NULL, 0, 0, NULL, NULL), &host);
    if (error) goto done;
    error = resolve_job(open_vm(host, vmx, 0, 0, NULL, NULL), &vm);
    if (error) goto done;
    error = properties(vm, VMX_FILE, &path, POWER_FLAGS, &flags, 0);
    if (!error && (!path || strcmp(path, vmx) != 0)) { error = 1; }
done:
    if (path) free_buffer(path);
    if (vm) release(vm);
    if (host) disconnect_host(host);
    if (error) return 3;
    const char *state = classify((unsigned)flags);
    if (!state) return 4;
    printf("{\"powerFlags\":%u,\"powerState\":\"%s\"}\n", (unsigned)flags, state);
    return 0;
}
static DWORD WINAPI watchdog(LPVOID unused) {
    (void)unused;
    Sleep(5000);
    TerminateProcess(GetCurrentProcess(), 124);
    return 0;
}

/* Deny UNC, devices, streams, non-canonical paths, links, offline files and mapped network drives.
 * Parent directory handles are kept until process exit without FILE_SHARE_DELETE. */
static int valid_local_path(const wchar_t *path, int is_vm) {
    size_t n = wcslen(path);
    if (n < 8 || n >= MAX_PATH || !((path[0] >= 'A' && path[0] <= 'Z') ||
        (path[0] >= 'a' && path[0] <= 'z')) || path[1] != ':' || path[2] != '\\' ||
        wcspbrk(path + 2, L":/*?<>|\"")) return 0;
    for (size_t i = 0; i < n; i++) if (path[i] < 32) return 0;
    if (is_vm ? _wcsicmp(path + n - 4, L".vmx") : _wcsicmp(wcsrchr(path, '\\') + 1, files[0])) return 0;
    wchar_t full[MAX_PATH] = {0};
    DWORD count = GetFullPathNameW(path, MAX_PATH, full, NULL);
    if (count != n || wcscmp(full, path)) return 0;
    wchar_t root[] = { path[0], ':', '\\', 0 };
    if (GetDriveTypeW(root) != DRIVE_FIXED) return 0;
    for (size_t i = 3; i <= n; i++) {
        if (full[i] != '\\' && full[i] != 0) continue;
        if (full[i - 1] == '.' || full[i - 1] == ' ') return 0;
        wchar_t saved = full[i];
        full[i] = 0;
        DWORD attr = GetFileAttributesW(full);
        if (attr == INVALID_FILE_ATTRIBUTES || (attr & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE)) ||
            (!!(attr & FILE_ATTRIBUTE_DIRECTORY) != (i != n))) return 0;
        if (i != n) {
            HANDLE d = CreateFileW(full, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
            BY_HANDLE_FILE_INFORMATION info;
            if (d == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(d, &info) ||
                (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return 0;
        }
        full[i] = saved;
    }
    return 1;
}

static int prepare_vix(const wchar_t *cli, int verify_only) {
    wchar_t paths[FILE_COUNT][MAX_PATH];
    size_t prefix = (size_t)(wcsrchr(cli, '\\') - cli) + 1;
    /* Keep a non-share-write/delete handle through query completion to pin each verified image. */
    for (int i = 0; i < FILE_COUNT; i++) {
        if (prefix + wcslen(files[i]) >= MAX_PATH) return 2;
        wmemcpy(paths[i], cli, prefix);
        wcscpy(paths[i] + prefix, files[i]);
        HANDLE file = CreateFileW(paths[i], GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        BY_HANDLE_FILE_INFORMATION info;
        if (file == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(file, &info) ||
            (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_DIRECTORY)) ||
            !trusted(paths[i], file)) return 5;
    }
    if (verify_only) {
        puts("{\"verified\":true,\"loaded\":false}");
        return 0;
    }
    /* Absolute names only. Never add the VMware directory, cwd or PATH to DLL search. */
    HMODULE module = NULL;
    for (int i = 1; i < FILE_COUNT; i++) {
        if (GetModuleHandleW(files[i])) return 6;
        module = LoadLibraryExW(paths[i], NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
        wchar_t actual[MAX_PATH];
        DWORD size = module ? GetModuleFileNameW(module, actual, MAX_PATH) : 0;
        if (!size || size >= MAX_PATH || _wcsicmp(actual, paths[i])) return 6;
    }
    return import_api(module) ? 0 : 6;
}

int wmain(int argc, wchar_t **argv) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)) return 2;
    if (argc == 2 && !wcscmp(argv[1], L"--self-test")) return self_test();
    int verify_only = argc == 3 && !wcscmp(argv[1], L"--verify-library");
    if (!verify_only && (argc != 4 || wcscmp(argv[1], L"--query-local"))) return 2;
    HANDLE timer = CreateThread(NULL, 0, watchdog, NULL, 0, NULL);
    if (!timer) return 2;
    CloseHandle(timer);
    if (!valid_local_path(argv[2], 0)) return 2;
    char vmx[4 * MAX_PATH] = {0};
    if (!verify_only && (!valid_local_path(argv[3], 1) ||
        !WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, argv[3], -1, vmx, sizeof(vmx), NULL, NULL))) return 2;
    int status = prepare_vix(argv[2], verify_only);
    if (status || verify_only) return status;
    return read_state(vmx);
}
