//! Hardware detection: CPU, RAM, CPU features and GPUs.
//!
//! Every GPU probe sits behind [`GpuSource`] so tests run on fixtures.

use std::path::{Path, PathBuf};

use crate::llm_types::{GpuInfo, GpuProbeSource, GpuVendor, HardwareProfile, LlmError};

const GIB: u64 = 1024 * 1024 * 1024;

/// A source of GPU information (NVML, sysfs, DXGI, Metal).
pub trait GpuSource {
    fn gpus(&self) -> Vec<GpuInfo>;
}

/// Static system facts gathered from `sysinfo` and the compile target.
#[derive(Debug, Clone, PartialEq)]
pub struct SystemFacts {
    pub os: String,
    pub arch: String,
    pub cpu_model: String,
    pub physical_cores: Option<u32>,
    pub logical_cores: u32,
    pub total_ram_bytes: u64,
    pub cpu_features: Vec<String>,
}

impl SystemFacts {
    pub fn detect() -> Self {
        // sysinfo >= 0.34 returns `Result` from constructors and static queries;
        // a failed probe degrades to empty/zero facts instead of aborting.
        let mut sys = sysinfo::System::new().ok();
        if let Some(sys) = sys.as_mut() {
            sys.refresh_memory();
            sys.refresh_cpu_all();
        }
        let os = match (sysinfo::System::name(), sysinfo::System::os_version()) {
            (Ok(n), Ok(v)) => format!("{n} {v}"),
            (Ok(n), Err(_)) => n,
            _ => std::env::consts::OS.to_string(),
        };
        let cpu_model = sys
            .as_ref()
            .and_then(|s| s.cpus().first())
            .map(|c| c.brand().trim().to_string())
            .unwrap_or_default();
        SystemFacts {
            os,
            arch: std::env::consts::ARCH.to_string(),
            cpu_model,
            physical_cores: sysinfo::System::physical_core_count()
                .ok()
                .map(|n| n as u32),
            logical_cores: sys.as_ref().map_or(0, |s| s.cpus().len() as u32),
            total_ram_bytes: sys.as_ref().map_or(0, |s| s.total_memory()),
            cpu_features: detect_cpu_features(),
        }
    }
}

#[allow(unused_mut)]
fn detect_cpu_features() -> Vec<String> {
    let mut features: Vec<String> = Vec::new();
    #[cfg(target_arch = "x86_64")]
    {
        if is_x86_feature_detected!("avx2") {
            features.push("avx2".into());
        }
        if is_x86_feature_detected!("avx512f") {
            features.push("avx512f".into());
        }
        if is_x86_feature_detected!("fma") {
            features.push("fma".into());
        }
    }
    #[cfg(target_arch = "aarch64")]
    features.push("neon".into());
    features
}

// ---------------------------------------------------------------- NVML

/// NVIDIA GPUs via `nvml-wrapper` (library loaded at runtime).
pub struct NvmlSource;

impl GpuSource for NvmlSource {
    fn gpus(&self) -> Vec<GpuInfo> {
        let Ok(nvml) = nvml_wrapper::Nvml::init() else {
            return Vec::new();
        };
        let driver = nvml.sys_driver_version().ok();
        let count = nvml.device_count().unwrap_or(0);
        (0..count)
            .filter_map(|i| {
                let dev = nvml.device_by_index(i).ok()?;
                let name = dev.name().ok()?;
                let vram = dev.memory_info().ok().map(|m| m.total);
                Some(GpuInfo {
                    vendor: GpuVendor::Nvidia,
                    name,
                    vram_bytes: vram,
                    unified_memory: false,
                    discrete: true,
                    driver: driver.clone(),
                    source: GpuProbeSource::Nvml,
                })
            })
            .collect()
    }
}

// --------------------------------------------------------------- sysfs

/// AMD/Intel (and fallback NVIDIA) GPUs via `/sys/class/drm`.
pub struct LinuxSysfsSource {
    root: PathBuf,
    /// Emit NVIDIA entries (only when NVML found nothing).
    include_nvidia: bool,
}

impl LinuxSysfsSource {
    pub fn new(root: impl Into<PathBuf>, include_nvidia: bool) -> Self {
        Self {
            root: root.into(),
            include_nvidia,
        }
    }
}

fn read_trimmed(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
}

fn parse_hex(s: &str) -> Option<u32> {
    u32::from_str_radix(s.trim_start_matches("0x").trim_start_matches("0X"), 16).ok()
}

impl GpuSource for LinuxSysfsSource {
    fn gpus(&self) -> Vec<GpuInfo> {
        let Ok(entries) = std::fs::read_dir(&self.root) else {
            return Vec::new();
        };
        let mut cards: Vec<PathBuf> = entries
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.strip_prefix("card").is_some_and(|rest| {
                    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit())
                })
            })
            .map(|e| e.path().join("device"))
            .collect();
        cards.sort();
        let mut out = Vec::new();
        for dev in cards {
            let Some(vendor_id) = read_trimmed(&dev.join("vendor")).and_then(|v| parse_hex(&v))
            else {
                continue;
            };
            let device_id = read_trimmed(&dev.join("device")).unwrap_or_default();
            let vram =
                read_trimmed(&dev.join("mem_info_vram_total")).and_then(|v| v.parse::<u64>().ok());
            let (vendor, label) = match vendor_id {
                0x1002 => (GpuVendor::Amd, "AMD"),
                0x8086 => (GpuVendor::Intel, "Intel"),
                0x10de if self.include_nvidia => (GpuVendor::Nvidia, "NVIDIA"),
                _ => continue,
            };
            let name = if device_id.is_empty() {
                label.to_string()
            } else {
                format!("{label} {device_id}")
            };
            let (vram_bytes, discrete) = match vendor {
                GpuVendor::Amd => (vram, vram.is_some_and(|v| v >= GIB)),
                GpuVendor::Intel => (None, false),
                _ => (None, true),
            };
            out.push(GpuInfo {
                vendor,
                name,
                vram_bytes,
                unified_memory: false,
                discrete,
                driver: None,
                source: GpuProbeSource::Sysfs,
            });
        }
        out
    }
}

// ---------------------------------------------------------------- DXGI

/// Any adapter via DXGI on Windows.
#[cfg(windows)]
pub struct DxgiSource;

#[cfg(windows)]
impl GpuSource for DxgiSource {
    fn gpus(&self) -> Vec<GpuInfo> {
        use windows::Win32::Graphics::Dxgi::{
            CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
        };
        let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let mut i = 0;
        while let Ok(adapter) = unsafe { factory.EnumAdapters1(i) } {
            i += 1;
            let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
                continue;
            };
            if desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                continue;
            }
            let len = desc
                .Description
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(desc.Description.len());
            let name = String::from_utf16_lossy(&desc.Description[..len]);
            let vendor = match desc.VendorId {
                0x10de => GpuVendor::Nvidia,
                0x1002 | 0x1022 => GpuVendor::Amd,
                0x8086 => GpuVendor::Intel,
                _ => GpuVendor::Other,
            };
            let dedicated = desc.DedicatedVideoMemory as u64;
            out.push(GpuInfo {
                vendor,
                name,
                vram_bytes: Some(dedicated),
                unified_memory: false,
                discrete: dedicated >= GIB,
                driver: None,
                source: GpuProbeSource::Dxgi,
            });
        }
        out
    }
}

// --------------------------------------------------------------- Apple

/// Apple Silicon unified memory on macOS.
#[cfg(target_os = "macos")]
pub struct AppleSource;

#[cfg(target_os = "macos")]
impl GpuSource for AppleSource {
    fn gpus(&self) -> Vec<GpuInfo> {
        if std::env::consts::ARCH != "aarch64" {
            return Vec::new();
        }
        vec![GpuInfo {
            vendor: GpuVendor::Apple,
            name: "Apple Silicon GPU".to_string(),
            vram_bytes: None,
            unified_memory: true,
            discrete: false,
            driver: None,
            source: GpuProbeSource::Metal,
        }]
    }
}

// ------------------------------------------------------------- profile

fn source_rank(s: GpuProbeSource) -> u8 {
    match s {
        GpuProbeSource::Nvml => 0,
        GpuProbeSource::Dxgi => 1,
        GpuProbeSource::Metal => 2,
        GpuProbeSource::Sysfs => 3,
        GpuProbeSource::Sysinfo => 4,
    }
}

fn same_physical(a: &GpuInfo, b: &GpuInfo) -> bool {
    if a.vendor != b.vendor || a.source == b.source {
        return false;
    }
    match (a.vram_bytes, b.vram_bytes) {
        (Some(x), Some(y)) => {
            // DXGI caps some adapters at 4 GiB; allow a loose match.
            let (lo, hi) = (x.min(y), x.max(y));
            hi - lo <= hi / 20 || (a.name.eq_ignore_ascii_case(&b.name) && lo > 0)
        }
        _ => true,
    }
}

/// Pure: merge duplicate reports and choose the primary GPU.
pub fn build_profile(sys: &SystemFacts, gpus: Vec<GpuInfo>) -> HardwareProfile {
    let mut sorted = gpus;
    sorted.sort_by_key(|g| source_rank(g.source));
    let mut kept: Vec<GpuInfo> = Vec::new();
    // Each kept GPU absorbs at most one lower-priority duplicate per source.
    let mut absorbed: Vec<Vec<GpuProbeSource>> = Vec::new();
    for g in sorted {
        let dup = kept
            .iter()
            .enumerate()
            .position(|(i, k)| same_physical(k, &g) && !absorbed[i].contains(&g.source));
        match dup {
            Some(i) => absorbed[i].push(g.source),
            None => {
                kept.push(g);
                absorbed.push(Vec::new());
            }
        }
    }
    let primary = kept
        .iter()
        .filter(|g| g.discrete)
        .max_by_key(|g| g.vram_bytes.unwrap_or(0))
        .or_else(|| kept.iter().find(|g| g.unified_memory))
        .or_else(|| kept.iter().find(|g| !g.discrete))
        .cloned();
    HardwareProfile {
        os: sys.os.clone(),
        arch: sys.arch.clone(),
        cpu_model: sys.cpu_model.clone(),
        physical_cores: sys.physical_cores,
        logical_cores: sys.logical_cores,
        total_ram_bytes: sys.total_ram_bytes,
        cpu_features: sys.cpu_features.clone(),
        gpus: kept,
        primary_gpu: primary,
    }
}

fn probe_blocking() -> HardwareProfile {
    let sys = SystemFacts::detect();
    let mut gpus = NvmlSource.gpus();
    let nvml_found = !gpus.is_empty();
    #[cfg(target_os = "linux")]
    gpus.extend(LinuxSysfsSource::new("/sys/class/drm", !nvml_found).gpus());
    #[cfg(not(target_os = "linux"))]
    let _ = nvml_found;
    #[cfg(windows)]
    gpus.extend(DxgiSource.gpus());
    #[cfg(target_os = "macos")]
    gpus.extend(AppleSource.gpus());
    build_profile(&sys, gpus)
}

#[tauri::command]
pub async fn hardware_profile() -> Result<HardwareProfile, LlmError> {
    // A panicking probe must not fail the command; fall back to facts only.
    match tauri::async_runtime::spawn_blocking(probe_blocking).await {
        Ok(p) => Ok(p),
        Err(_) => Ok(build_profile(&SystemFacts::detect(), Vec::new())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn facts() -> SystemFacts {
        SystemFacts {
            os: "TestOS 1".into(),
            arch: "x86_64".into(),
            cpu_model: "Test CPU".into(),
            physical_cores: Some(8),
            logical_cores: 16,
            total_ram_bytes: 64 * GIB,
            cpu_features: vec!["avx2".into()],
        }
    }

    fn gpu(
        vendor: GpuVendor,
        name: &str,
        vram: Option<u64>,
        discrete: bool,
        source: GpuProbeSource,
    ) -> GpuInfo {
        GpuInfo {
            vendor,
            name: name.into(),
            vram_bytes: vram,
            unified_memory: false,
            discrete,
            driver: None,
            source,
        }
    }

    fn nvidia12() -> GpuInfo {
        gpu(
            GpuVendor::Nvidia,
            "RTX 4000 Ada",
            Some(12 * GIB),
            true,
            GpuProbeSource::Nvml,
        )
    }
    fn intel() -> GpuInfo {
        gpu(
            GpuVendor::Intel,
            "Intel 0x1",
            None,
            false,
            GpuProbeSource::Sysfs,
        )
    }
    fn amd8() -> GpuInfo {
        gpu(
            GpuVendor::Amd,
            "AMD 0x2",
            Some(8 * GIB),
            true,
            GpuProbeSource::Sysfs,
        )
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!("fin-app-hw-{tag}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn card(root: &Path, n: &str, vendor: &str, device: &str, vram: Option<&str>) {
        let d = root.join(n).join("device");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("vendor"), format!("{vendor}\n")).unwrap();
        fs::write(d.join("device"), format!("{device}\n")).unwrap();
        if let Some(v) = vram {
            fs::write(d.join("mem_info_vram_total"), format!("{v}\n")).unwrap();
        }
    }

    #[test]
    fn sysfs_reads_amd_and_intel() {
        let t = TempDir::new("amdintel");
        card(
            &t.0,
            "card0",
            "0x1002",
            "0x73bf",
            Some(&(8 * GIB).to_string()),
        );
        card(&t.0, "card1", "0x8086", "0x9a49", None);
        // connector dir must be ignored
        fs::create_dir_all(t.0.join("card0-DP-1")).unwrap();
        let g = LinuxSysfsSource::new(&t.0, true).gpus();
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].vendor, GpuVendor::Amd);
        assert!(g[0].discrete);
        assert_eq!(g[0].vram_bytes, Some(8 * GIB));
        assert_eq!(g[0].name, "AMD 0x73bf");
        assert_eq!(g[0].source, GpuProbeSource::Sysfs);
        assert_eq!(g[1].vendor, GpuVendor::Intel);
        assert!(!g[1].discrete);
        assert_eq!(g[1].vram_bytes, None);
    }

    #[test]
    fn sysfs_small_amd_is_not_discrete() {
        let t = TempDir::new("smallamd");
        card(
            &t.0,
            "card0",
            "0x1002",
            "0x1638",
            Some(&(512u64 * 1024 * 1024).to_string()),
        );
        let g = LinuxSysfsSource::new(&t.0, true).gpus();
        assert!(!g[0].discrete);
    }

    #[test]
    fn sysfs_nvidia_only_when_nvml_empty() {
        let t = TempDir::new("nv");
        card(&t.0, "card0", "0x10de", "0x27b0", None);
        assert!(LinuxSysfsSource::new(&t.0, false).gpus().is_empty());
        let g = LinuxSysfsSource::new(&t.0, true).gpus();
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].vendor, GpuVendor::Nvidia);
        assert_eq!(g[0].vram_bytes, None);
    }

    #[test]
    fn sysfs_missing_root_is_empty() {
        assert!(LinuxSysfsSource::new("/nonexistent-fin-app-root", true)
            .gpus()
            .is_empty());
    }

    #[test]
    fn primary_is_nvidia_over_intel() {
        let p = build_profile(&facts(), vec![intel(), nvidia12()]);
        assert_eq!(p.gpus.len(), 2);
        assert_eq!(p.primary_gpu.unwrap().vendor, GpuVendor::Nvidia);
    }

    #[test]
    fn primary_is_amd_over_intel() {
        let p = build_profile(&facts(), vec![intel(), amd8()]);
        assert_eq!(p.primary_gpu.unwrap().vendor, GpuVendor::Amd);
    }

    #[test]
    fn no_gpu_means_no_primary() {
        let p = build_profile(&facts(), vec![]);
        assert!(p.gpus.is_empty());
        assert!(p.primary_gpu.is_none());
        assert_eq!(p.total_ram_bytes, 64 * GIB);
    }

    #[test]
    fn integrated_only_is_primary_fallback() {
        let p = build_profile(&facts(), vec![intel()]);
        assert_eq!(p.primary_gpu.unwrap().vendor, GpuVendor::Intel);
    }

    #[test]
    fn duplicate_nvidia_from_nvml_and_sysfs_is_merged() {
        let sysfs_nv = gpu(
            GpuVendor::Nvidia,
            "NVIDIA 0x27b0",
            None,
            true,
            GpuProbeSource::Sysfs,
        );
        let p = build_profile(&facts(), vec![sysfs_nv, nvidia12()]);
        assert_eq!(p.gpus.len(), 1);
        assert_eq!(p.gpus[0].source, GpuProbeSource::Nvml);
    }

    #[test]
    fn dxgi_preferred_over_sysfs() {
        let dx = gpu(
            GpuVendor::Amd,
            "Radeon",
            Some(8 * GIB),
            true,
            GpuProbeSource::Dxgi,
        );
        let p = build_profile(&facts(), vec![amd8(), dx]);
        assert_eq!(p.gpus.len(), 1);
        assert_eq!(p.gpus[0].source, GpuProbeSource::Dxgi);
    }

    #[test]
    fn two_nvml_cards_are_not_merged() {
        let p = build_profile(&facts(), vec![nvidia12(), nvidia12()]);
        assert_eq!(p.gpus.len(), 2);
    }

    #[test]
    fn apple_unified_is_primary() {
        let apple = GpuInfo {
            vendor: GpuVendor::Apple,
            name: "Apple M3".into(),
            vram_bytes: None,
            unified_memory: true,
            discrete: false,
            driver: None,
            source: GpuProbeSource::Metal,
        };
        let p = build_profile(&facts(), vec![intel(), apple]);
        assert_eq!(p.primary_gpu.unwrap().vendor, GpuVendor::Apple);
    }

    #[test]
    fn sysfs_amd_discrete_boundary_is_one_gib() {
        let t = TempDir::new("amdedge");
        card(&t.0, "card0", "0x1002", "0x1", Some(&GIB.to_string()));
        card(&t.0, "card1", "0x1002", "0x2", Some(&(GIB - 1).to_string()));
        let g = LinuxSysfsSource::new(&t.0, true).gpus();
        assert_eq!(g.len(), 2);
        assert!(g[0].discrete);
        assert!(!g[1].discrete);
    }

    #[test]
    fn primary_is_discrete_with_largest_vram() {
        let amd16 = gpu(
            GpuVendor::Amd,
            "AMD 0x3",
            Some(16 * GIB),
            true,
            GpuProbeSource::Sysfs,
        );
        let p = build_profile(&facts(), vec![nvidia12(), amd16.clone(), amd8()]);
        assert_eq!(p.gpus.len(), 3);
        assert_eq!(p.primary_gpu, Some(amd16));
    }

    #[test]
    fn apple_unified_beats_earlier_integrated() {
        let igpu = gpu(
            GpuVendor::Intel,
            "Intel iGPU",
            None,
            false,
            GpuProbeSource::Dxgi,
        );
        let apple = GpuInfo {
            unified_memory: true,
            ..gpu(
                GpuVendor::Apple,
                "Apple M3",
                None,
                false,
                GpuProbeSource::Metal,
            )
        };
        let p = build_profile(&facts(), vec![igpu, apple]);
        assert_eq!(p.gpus[0].vendor, GpuVendor::Intel);
        assert_eq!(p.primary_gpu.unwrap().vendor, GpuVendor::Apple);
    }

    #[test]
    fn extra_lower_priority_card_is_kept() {
        let dx = || {
            gpu(
                GpuVendor::Nvidia,
                "RTX 4000 Ada",
                Some(12 * GIB),
                true,
                GpuProbeSource::Dxgi,
            )
        };
        let p = build_profile(&facts(), vec![dx(), nvidia12(), dx()]);
        assert_eq!(p.gpus.len(), 2);
        assert_eq!(p.gpus[0].source, GpuProbeSource::Nvml);
        assert_eq!(p.gpus[1].source, GpuProbeSource::Dxgi);
    }

    #[test]
    #[ignore = "live hardware probe"]
    fn live_profile() {
        let p = probe_blocking();
        println!("{}", serde_json::to_string_pretty(&p).unwrap());
        assert!(p.total_ram_bytes > 0);
    }
}
