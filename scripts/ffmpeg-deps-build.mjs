/**
 * Shared builders for FFmpeg's locked static media dependencies (`x264` and `dav1d`)
 * plus a minimal POSIX `pkg-config` shim so Windows, macOS (bare Xcode CLT), and Linux
 * all build without Homebrew, Python/Meson, or host pkg-config leakage.
 */

export const X264_COMMIT = 'b35605ace3ddf7c1a5d67a2eb553f034aef41d55'
export const DAV1D_VERSION = '1.5.5'

export const DAV1D_COMMON_SOURCES = Object.freeze([
  'cdf.c',
  'cpu.c',
  'ctx.c',
  'data.c',
  'decode.c',
  'dequant_tables.c',
  'getbits.c',
  'intra_edge.c',
  'itx_1d.c',
  'lf_mask.c',
  'lib.c',
  'log.c',
  'mem.c',
  'msac.c',
  'obu.c',
  'pal.c',
  'picture.c',
  'qm.c',
  'ref.c',
  'refmvs.c',
  'scan.c',
  'tables.c',
  'thread_task.c',
  'warpmv.c',
  'wedge.c',
])

export const DAV1D_TMPL_SOURCES = Object.freeze([
  'cdef_apply_tmpl.c',
  'cdef_tmpl.c',
  'fg_apply_tmpl.c',
  'filmgrain_tmpl.c',
  'ipred_prepare_tmpl.c',
  'ipred_tmpl.c',
  'itx_tmpl.c',
  'lf_apply_tmpl.c',
  'loopfilter_tmpl.c',
  'looprestoration_tmpl.c',
  'lr_apply_tmpl.c',
  'mc_tmpl.c',
  'recon_tmpl.c',
])

export const DAV1D_X86_ASM_SOURCES = Object.freeze([
  'x86/cpuid.asm',
  'x86/lf_mask.asm',
  'x86/msac.asm',
  'x86/pal.asm',
  'x86/refmvs.asm',
  'x86/itx_avx512.asm',
  'x86/cdef_avx2.asm',
  'x86/cdef_avx512.asm',
  'x86/itx_avx2.asm',
  'x86/cdef_sse.asm',
  'x86/itx_sse.asm',
  'x86/filmgrain_avx512.asm',
  'x86/ipred_avx512.asm',
  'x86/loopfilter_avx512.asm',
  'x86/looprestoration_avx512.asm',
  'x86/mc_avx512.asm',
  'x86/filmgrain_avx2.asm',
  'x86/ipred_avx2.asm',
  'x86/loopfilter_avx2.asm',
  'x86/looprestoration_avx2.asm',
  'x86/mc_avx2.asm',
  'x86/filmgrain_sse.asm',
  'x86/ipred_sse.asm',
  'x86/loopfilter_sse.asm',
  'x86/looprestoration_sse.asm',
  'x86/mc_sse.asm',
  'x86/cdef16_avx512.asm',
  'x86/filmgrain16_avx512.asm',
  'x86/ipred16_avx512.asm',
  'x86/itx16_avx512.asm',
  'x86/loopfilter16_avx512.asm',
  'x86/looprestoration16_avx512.asm',
  'x86/mc16_avx512.asm',
  'x86/cdef16_avx2.asm',
  'x86/filmgrain16_avx2.asm',
  'x86/ipred16_avx2.asm',
  'x86/itx16_avx2.asm',
  'x86/loopfilter16_avx2.asm',
  'x86/looprestoration16_avx2.asm',
  'x86/mc16_avx2.asm',
  'x86/cdef16_sse.asm',
  'x86/filmgrain16_sse.asm',
  'x86/ipred16_sse.asm',
  'x86/itx16_sse.asm',
  'x86/loopfilter16_sse.asm',
  'x86/looprestoration16_sse.asm',
  'x86/mc16_sse.asm',
])

export const DAV1D_PUBLIC_HEADERS = Object.freeze([
  'common.h',
  'data.h',
  'dav1d.h',
  'headers.h',
  'picture.h',
  'version.h',
])

export function renderDav1dVcsVersionH(version = DAV1D_VERSION) {
  return `/* auto-generated */\n#define DAV1D_VERSION "${version}"\n`
}

export function renderDav1dConfigH({ platform, arch, enableAsm }) {
  const isWin = platform === 'win32'
  const isMac = platform === 'darwin'
  const isLinux = platform === 'linux'
  const isX64 = arch === 'x64'
  const isArm64 = arch === 'arm64'
  const lines = [
    '/* auto-generated for static libdav1d build */',
    '#pragma once',
    '#define CONFIG_8BPC 1',
    '#define CONFIG_16BPC 1',
    `#define HAVE_ASM ${enableAsm ? 1 : 0}`,
    '#define CONFIG_ASM_DEBUG 0',
    '#define TRIM_DSP_FUNCTIONS 0',
    '#define CONFIG_LOG 0',
    '#define ENDIANNESS_BIG 0',
    `#define ARCH_X86 ${isX64 ? 1 : 0}`,
    `#define ARCH_X86_64 ${isX64 ? 1 : 0}`,
    '#define ARCH_X86_32 0',
    `#define ARCH_AARCH64 ${isArm64 ? 1 : 0}`,
    '#define ARCH_ARM 0',
    '#define ARCH_PPC64LE 0',
    '#define ARCH_RISCV 0',
    '#define ARCH_RV32 0',
    '#define ARCH_RV64 0',
    '#define ARCH_LOONGARCH 0',
    '#define ARCH_LOONGARCH32 0',
    '#define ARCH_LOONGARCH64 0',
    `#define PREFIX ${isMac ? 1 : 0}`,
    '#define HAVE_C11_GENERIC 1',
    `#define HAVE_SYS_TYPES_H 1`,
    `#define HAVE_UNISTD_H ${isWin ? 0 : 1}`,
    `#define HAVE_IO_H ${isWin ? 1 : 0}`,
    `#define HAVE_CLOCK_GETTIME ${isWin ? 0 : 1}`,
    `#define HAVE_SIGACTION ${isWin ? 0 : 1}`,
    `#define HAVE_POSIX_MEMALIGN ${isWin ? 0 : 1}`,
    '#define HAVE_MEMALIGN 0',
    `#define HAVE_ALIGNED_ALLOC ${isLinux ? 1 : 0}`,
    `#define HAVE_DLSYM ${isLinux ? 1 : 0}`,
    '#define HAVE_PTHREAD_NP_H 0',
    `#define HAVE_GETAUXVAL ${isLinux && isArm64 ? 1 : 0}`,
    '#define HAVE_ELF_AUX_INFO 0',
    `#define HAVE_PTHREAD_GETAFFINITY_NP ${isLinux ? 1 : 0}`,
    `#define HAVE_PTHREAD_SETAFFINITY_NP ${isLinux ? 1 : 0}`,
    `#define HAVE_PTHREAD_SETNAME_NP ${isWin ? 0 : 1}`,
    '#define HAVE_PTHREAD_SET_NAME_NP 0',
    '#define HAVE_AS_FUNC 0',
    '#define HAVE_AS_ARCH_DIRECTIVE 0',
  ]
  if (isWin) {
    lines.push(
      '#define _WIN32_WINNT 0x0601',
      '#define UNICODE 1',
      '#define _UNICODE 1',
      '#define __USE_MINGW_ANSI_STDIO 1',
      '#define _CRT_DECLARE_NONSTDC_NAMES 1',
      '#define _FILE_OFFSET_BITS 64',
    )
  }
  return lines.join('\n') + '\n'
}

export function renderDav1dConfigAsm({ platform, arch }) {
  if (arch !== 'x64') return ''
  return [
    '%define private_prefix dav1d',
    '%define ARCH_X86_64 1',
    '%define ARCH_X86_32 0',
    '%define PIC 1',
    '%define STACK_ALIGNMENT 16',
    '%define FORCE_VEX_ENCODING 0',
    ...(platform === 'darwin' ? ['%define PREFIX 1'] : []),
    '',
  ].join('\n')
}

export function renderDav1dPc({ prefix, version = DAV1D_VERSION, libsPrivate = '' }) {
  return [
    `prefix=${prefix}`,
    'exec_prefix=${prefix}',
    'libdir=${exec_prefix}/lib',
    'includedir=${prefix}/include',
    '',
    'Name: libdav1d',
    'Description: AV1 decoding library',
    `Version: ${version}`,
    `Libs: -L\${libdir} -ldav1d${libsPrivate ? ' ' + libsPrivate : ''}`,
    `Libs.private:${libsPrivate ? ' ' + libsPrivate : ''}`,
    'Cflags: -I${includedir}',
    '',
  ].join('\n')
}

export function renderDav1dMakefile({
  platform,
  enableAsm,
  srcDir = '../dav1d-source',
  prefix = '../deps-prefix',
  cc = 'gcc',
  ar = 'ar',
  ranlib = 'ranlib',
  nasm = 'nasm',
  extraCflags = '',
}) {
  const isWin = platform === 'win32'
  const commonFiles = [
    ...DAV1D_COMMON_SOURCES,
    ...(isWin ? ['win32/thread.c'] : []),
    ...(enableAsm && isWin ? ['x86/cpu.c'] : []),
  ]
  const asmFiles = enableAsm && isWin ? [...DAV1D_X86_ASM_SOURCES] : []
  const commonObjs = commonFiles.map(file => `obj/${file.replaceAll('/', '__').replace(/\.c$/, '.o')}`)
  const bit8Objs = DAV1D_TMPL_SOURCES.map(file => `obj/b8_${file.replace(/\.c$/, '.o')}`)
  const bit16Objs = DAV1D_TMPL_SOURCES.map(file => `obj/b16_${file.replace(/\.c$/, '.o')}`)
  const asmObjs = asmFiles.map(file => `obj/asm_${file.replaceAll('/', '__').replace(/\.asm$/, '.o')}`)
  const allObjs = [...commonObjs, ...bit8Objs, ...bit16Objs, ...asmObjs]

  const baseCflags = [
    '-std=c11',
    '-O3',
    '-DNDEBUG',
    '-fvisibility=hidden',
    ...(isWin ? ['-march=x86-64', '-mcmodel=small', '-static-libgcc'] : ['-fPIC']),
    ...(platform === 'linux' ? ['-D_GNU_SOURCE'] : []),
    extraCflags,
    `-I.`,
    `-Iinclude`,
    `-I${srcDir}`,
    `-I${srcDir}/include`,
    `-I${srcDir}/include/dav1d`,
  ].filter(Boolean).join(' ')

  const rules = [
    `CC := ${cc}`,
    `AR := ${ar}`,
    `RANLIB := ${ranlib}`,
    `NASM := ${nasm}`,
    `SRC := ${srcDir}`,
    `PREFIX := ${prefix}`,
    `CFLAGS := ${baseCflags}`,
    `OBJS := ${allObjs.join(' ')}`,
    '',
    '.PHONY: all install',
    'all: libdav1d.a',
    '',
    'obj:',
    '\tmkdir -p obj',
    '',
    'libdav1d.a: $(OBJS)',
    '\trm -f $@',
    '\t$(AR) rcs $@ $(OBJS)',
    '\t$(RANLIB) $@',
    '',
    'install: libdav1d.a',
    '\tmkdir -p $(PREFIX)/lib/pkgconfig $(PREFIX)/include/dav1d',
    '\tcp libdav1d.a $(PREFIX)/lib/libdav1d.a',
    `\tcp ${DAV1D_PUBLIC_HEADERS.map(h => `$(SRC)/include/dav1d/${h}`).join(' ')} $(PREFIX)/include/dav1d/`,
    '\tcp dav1d.pc $(PREFIX)/lib/pkgconfig/dav1d.pc',
    '',
  ]

  for (let i = 0; i < commonFiles.length; i++) {
    rules.push(`${commonObjs[i]}: $(SRC)/src/${commonFiles[i]} config.h include/vcs_version.h | obj`)
    rules.push('\t$(CC) $(CFLAGS) -c $< -o $@')
  }
  for (let i = 0; i < DAV1D_TMPL_SOURCES.length; i++) {
    const src = `$(SRC)/src/${DAV1D_TMPL_SOURCES[i]}`
    rules.push(`${bit8Objs[i]}: ${src} config.h include/vcs_version.h | obj`)
    rules.push('\t$(CC) $(CFLAGS) -DBITDEPTH=8 -c $< -o $@')
    rules.push(`${bit16Objs[i]}: ${src} config.h include/vcs_version.h | obj`)
    rules.push('\t$(CC) $(CFLAGS) -DBITDEPTH=16 -c $< -o $@')
  }
  for (let i = 0; i < asmFiles.length; i++) {
    rules.push(`${asmObjs[i]}: $(SRC)/src/${asmFiles[i]} config.asm | obj`)
    rules.push('\t$(NASM) -f win64 -DWIN64 -I $(SRC)/src/ -I ./ $< -o $@')
  }

  return rules.join('\n') + '\n'
}

/**
 * Minimal POSIX sh `pkg-config` wrapper that resolves `.pc` files from `PKG_CONFIG_PATH`
 * first (our freshly built static `x264` and `dav1d`) and delegates everything else to an
 * optional system `fallbackBin` (e.g. `/usr/bin/pkg-config` for Linux `gnutls`).
 */
export function renderPkgConfigShim({ fallbackBin = '' } = {}) {
  return `#!/bin/sh
set -eu

FALLBACK_BIN=${fallbackBin ? `'${fallbackBin.replaceAll("'", "'\\''")}'` : "''"}

want_version=0
want_exists=0
want_cflags=0
want_libs=0
want_modversion=0
want_static=0
want_variable=""
atleast_version=""
pkgs=""

for arg in "$@"; do
  case "$arg" in
    --version) want_version=1 ;;
    --exists) want_exists=1 ;;
    --cflags) want_cflags=1 ;;
    --libs) want_libs=1 ;;
    --modversion) want_modversion=1 ;;
    --static) want_static=1 ;;
    --variable=*) want_variable="\${arg#--variable=}" ;;
    --atleast-pkgconfig-version=*)
      # Report 0.29.2 compatibility
      exit 0
      ;;
    --atleast-version=*) atleast_version="\${arg#--atleast-version=}" ;;
    --silence-errors|--errors-to-stdout|--print-errors|--short-errors|--uninstalled) ;;
    -*) ;;
    *)
      if [ -z "$pkgs" ]; then pkgs="$arg"; else pkgs="$pkgs $arg"; fi
      ;;
  esac
done

if [ "$want_version" -eq 1 ]; then
  echo "0.29.2"
  exit 0
fi

# Parse package specs (supporting both "dav1d >= 1.0.0" as one arg and separate args)
parsed_pkgs=""
req_op=""
req_ver=""
expect_ver=0
for tok in $pkgs; do
  if [ "$expect_ver" -eq 1 ]; then
    req_ver="$tok"
    expect_ver=0
    continue
  fi
  case "$tok" in
    ">="|"<="|"="|">"|"<")
      req_op="$tok"
      expect_ver=1
      ;;
    *)
      parsed_pkgs="$parsed_pkgs $tok"
      ;;
  esac
done

find_pc() {
  name="$1"
  old_ifs="$IFS"
  IFS=":"
  for dir in \${PKG_CONFIG_PATH:-}; do
    if [ -n "$dir" ] && [ -f "$dir/$name.pc" ]; then
      IFS="$old_ifs"
      echo "$dir/$name.pc"
      return 0
    fi
  done
  IFS="$old_ifs"
  return 1
}

ver_ge() {
  # Compare dotted numeric versions ($1 >= $2)
  v1="$1"; v2="$2"
  i=1
  while [ "$i" -le 4 ]; do
    a=$(printf '%s' "$v1" | awk -F'[.-]' -v k="$i" '{print ($k+0)}')
    b=$(printf '%s' "$v2" | awk -F'[.-]' -v k="$i" '{print ($k+0)}')
    if [ "$a" -gt "$b" ]; then return 0; fi
    if [ "$a" -lt "$b" ]; then return 1; fi
    i=$((i + 1))
  done
  return 0
}

all_local=1
for p in $parsed_pkgs; do
  if ! find_pc "$p" >/dev/null 2>&1; then
    all_local=0
    break
  fi
done

if [ "$all_local" -eq 0 ]; then
  if [ -n "$FALLBACK_BIN" ] && [ -x "$FALLBACK_BIN" ]; then
    exec "$FALLBACK_BIN" "$@"
  fi
  exit 1
fi

read_pc() {
  pc="$1"
  prefix=""
  exec_prefix=""
  libdir=""
  includedir=""
  version=""
  cflags=""
  libs=""
  libs_private=""
  while IFS= read -r line || [ -n "$line" ]; do
    line=$(printf '%s' "$line" | tr -d '\\r')
    case "$line" in
      ""|"#"*) continue ;;
      prefix=*) prefix="\${line#prefix=}" ;;
      exec_prefix=*) exec_prefix="\${line#exec_prefix=}" ;;
      libdir=*) libdir="\${line#libdir=}" ;;
      includedir=*) includedir="\${line#includedir=}" ;;
      Version:*) version=$(printf '%s' "\${line#Version:}" | sed 's/^[[:space:]]*//') ;;
      Cflags:*) cflags=$(printf '%s' "\${line#Cflags:}" | sed 's/^[[:space:]]*//') ;;
      Libs:*) libs=$(printf '%s' "\${line#Libs:}" | sed 's/^[[:space:]]*//') ;;
      Libs.private:*) libs_private=$(printf '%s' "\${line#Libs.private:}" | sed 's/^[[:space:]]*//') ;;
    esac
  done < "$pc"

  expand() {
    val="$1"
    # Resolve standard pc variables up to 3 passes
    for _pass in 1 2 3; do
      val=$(printf '%s' "$val" | sed \\
        -e "s|\\\${prefix}|$prefix|g" \\
        -e "s|\\\${exec_prefix}|$exec_prefix|g" \\
        -e "s|\\\${libdir}|$libdir|g" \\
        -e "s|\\\${includedir}|$includedir|g")
    done
    printf '%s' "$val"
  }

  exec_prefix=$(expand "$exec_prefix")
  libdir=$(expand "$libdir")
  includedir=$(expand "$includedir")
  cflags=$(expand "$cflags")
  libs=$(expand "$libs")
  libs_private=$(expand "$libs_private")

  if [ -n "$atleast_version" ] && ! ver_ge "$version" "$atleast_version"; then
    exit 1
  fi
  if [ "$req_op" = ">=" ] && [ -n "$req_ver" ] && ! ver_ge "$version" "$req_ver"; then
    exit 1
  fi

  if [ -n "$want_variable" ]; then
    case "$want_variable" in
      prefix) printf '%s\\n' "$prefix" ;;
      exec_prefix) printf '%s\\n' "$exec_prefix" ;;
      libdir) printf '%s\\n' "$libdir" ;;
      includedir) printf '%s\\n' "$includedir" ;;
    esac
    return 0
  fi

  if [ "$want_modversion" -eq 1 ]; then
    printf '%s\\n' "$version"
    return 0
  fi

  out=""
  if [ "$want_cflags" -eq 1 ] && [ -n "$cflags" ]; then
    out="$cflags"
  fi
  if [ "$want_libs" -eq 1 ]; then
    if [ -n "$libs" ]; then out="\${out:+$out }$libs"; fi
    if [ "$want_static" -eq 1 ] && [ -n "$libs_private" ]; then
      out="\${out:+$out }$libs_private"
    fi
  fi
  if [ -n "$out" ]; then
    printf '%s ' "$out"
  fi
}

printed=""
for p in $parsed_pkgs; do
  pc=$(find_pc "$p")
  res=$(read_pc "$pc")
  if [ -n "$res" ]; then printed="\${printed:+$printed }$res"; fi
done

if [ "$want_exists" -eq 1 ] && [ "$want_cflags" -eq 0 ] && [ "$want_libs" -eq 0 ] && [ "$want_modversion" -eq 0 ] && [ -z "$want_variable" ]; then
  exit 0
fi

if [ -n "$printed" ]; then
  printf '%s\\n' "$printed"
fi
exit 0
`
}
