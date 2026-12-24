# Optional: Place a standalone ARM64 Android ELF `redis-server` binary here:
#   android-app/app/src/main/jniLibs/arm64-v8a/libredis-server.so
#
# How to compile statically with Android NDK (on Linux/WSL/macOS):
#   export NDK=/path/to/android-ndk
#   export CC=$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android26-clang
#   git clone --depth 1 --branch 7.2.4 https://github.com/redis/redis.git
#   cd redis/src && make CC="$CC" CFLAGS="-O2 -fPIE" LDFLAGS="-pie -static-libgcc" MALLOC=libc USE_SYSTEMD=no redis-server
#   cp redis-server /path/to/android-app/app/src/main/jniLibs/arm64-v8a/libredis-server.so
Write-Host "Target native library path: android-app\app\src\main\jniLibs\arm64-v8a\libredis-server.so"
