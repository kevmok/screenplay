//! The public accessibility (HIServices), CoreGraphics and ImageIO calls the helper makes, with
//! safe wrappers for the CF values they pass around. One private call is used:
//! `_AXUIElementGetWindow`, which maps an AX window to its CGWindowID (read-only; every AX
//! automation tool uses it). Its fallback is matching the window's frame.

#![allow(non_upper_case_globals, non_snake_case, dead_code)]

use core_foundation::array::{CFArray, CFArrayRef};
use core_foundation::base::{CFGetTypeID, CFRelease, CFRetain, CFType, CFTypeID, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::CFDictionaryRef;
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use core_foundation::url::CFURLRef;
use core_foundation::{declare_TCFType, impl_TCFType};
use std::ffi::c_void;

pub type AXError = i32;
pub const kAXErrorSuccess: AXError = 0;
pub const kAXErrorFailure: AXError = -25200;
pub const kAXErrorIllegalArgument: AXError = -25201;
pub const kAXErrorInvalidUIElement: AXError = -25202;
pub const kAXErrorCannotComplete: AXError = -25204;
pub const kAXErrorAttributeUnsupported: AXError = -25205;
pub const kAXErrorActionUnsupported: AXError = -25206;
pub const kAXErrorAPIDisabled: AXError = -25211;
pub const kAXErrorNoValue: AXError = -25212;

pub const kAXValueCGPointType: u32 = 1;
pub const kAXValueCGSizeType: u32 = 2;
pub const kAXValueCGRectType: u32 = 3;
pub const kAXValueCFRangeType: u32 = 4;
pub const kAXValueAXErrorType: u32 = 5;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CGPoint {
    pub x: f64,
    pub y: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CGSize {
    pub width: f64,
    pub height: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CGRect {
    pub origin: CGPoint,
    pub size: CGSize,
}
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CFRange {
    pub location: isize,
    pub length: isize,
}

pub enum __AXUIElement {}
pub type AXUIElementRef = *const __AXUIElement;
pub enum __AXValue {}
pub type AXValueRef = *const __AXValue;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    pub fn AXIsProcessTrusted() -> bool;
    pub fn AXUIElementGetTypeID() -> CFTypeID;
    pub fn AXValueGetTypeID() -> CFTypeID;
    pub fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    pub fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    pub fn AXUIElementCopyAttributeValue(e: AXUIElementRef, a: CFStringRef, v: *mut CFTypeRef) -> AXError;
    pub fn AXUIElementCopyMultipleAttributeValues(
        e: AXUIElementRef,
        attrs: CFArrayRef,
        options: u32,
        values: *mut CFArrayRef,
    ) -> AXError;
    pub fn AXUIElementSetAttributeValue(e: AXUIElementRef, a: CFStringRef, v: CFTypeRef) -> AXError;
    pub fn AXUIElementIsAttributeSettable(e: AXUIElementRef, a: CFStringRef, s: *mut u8) -> AXError;
    pub fn AXUIElementPerformAction(e: AXUIElementRef, action: CFStringRef) -> AXError;
    pub fn AXUIElementCopyActionNames(e: AXUIElementRef, names: *mut CFArrayRef) -> AXError;
    pub fn AXUIElementCopyAttributeNames(e: AXUIElementRef, names: *mut CFArrayRef) -> AXError;
    pub fn AXUIElementGetPid(e: AXUIElementRef, pid: *mut i32) -> AXError;
    pub fn AXUIElementSetMessagingTimeout(e: AXUIElementRef, seconds: f32) -> AXError;
    pub fn AXValueCreate(t: u32, v: *const c_void) -> AXValueRef;
    pub fn AXValueGetType(v: AXValueRef) -> u32;
    pub fn AXValueGetValue(v: AXValueRef, t: u32, out: *mut c_void) -> bool;
    pub fn _AXUIElementGetWindow(e: AXUIElementRef, wid: *mut u32) -> AXError;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    pub fn CGPreflightScreenCaptureAccess() -> bool;
    pub fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
    pub fn CGWindowListCopyWindowInfo(option: u32, relative: u32) -> CFArrayRef;
    pub fn CGGetDisplaysWithPoint(p: CGPoint, max: u32, displays: *mut u32, count: *mut u32) -> i32;
    pub fn CGDisplayBounds(d: u32) -> CGRect;
    pub fn CGMainDisplayID() -> u32;
    pub fn CGDisplayCopyDisplayMode(d: u32) -> *const c_void;
    pub fn CGDisplayModeGetPixelWidth(m: *const c_void) -> usize;
    pub fn CGDisplayModeGetWidth(m: *const c_void) -> usize;
    pub fn CGDisplayModeRelease(m: *const c_void);
}

#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    pub fn CGImageDestinationCreateWithURL(url: CFURLRef, ty: CFStringRef, count: usize, opts: CFDictionaryRef) -> CFTypeRef;
    pub fn CGImageDestinationAddImage(dest: CFTypeRef, image: *const c_void, props: CFDictionaryRef);
    pub fn CGImageDestinationFinalize(dest: CFTypeRef) -> bool;
    pub static kCGImageDestinationLossyCompressionQuality: CFStringRef;
}

extern "C" {
    pub fn mach_absolute_time() -> u64;
    pub fn mach_timebase_info(info: *mut MachTimebase) -> i32;
}
#[repr(C)]
#[derive(Default)]
pub struct MachTimebase {
    pub numer: u32,
    pub denom: u32,
}

/// Seconds on the host clock: the clock ScreenCaptureKit stamps frames with.
pub fn host_seconds() -> f64 {
    host_ticks_to_seconds(unsafe { mach_absolute_time() })
}

pub fn host_ticks_to_seconds(ticks: u64) -> f64 {
    let mut tb = MachTimebase::default();
    unsafe { mach_timebase_info(&mut tb) };
    ticks as f64 * tb.numer as f64 / tb.denom as f64 / 1e9
}

declare_TCFType!(AXUIElement, AXUIElementRef);
impl_TCFType!(AXUIElement, AXUIElementRef, AXUIElementGetTypeID);
declare_TCFType!(AXValue, AXValueRef);
impl_TCFType!(AXValue, AXValueRef, AXValueGetTypeID);

unsafe impl Send for AXUIElement {}

impl std::fmt::Debug for AXUIElement {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "AXUIElement({:p})", self.as_concrete_TypeRef())
    }
}

pub fn cfstr(s: &str) -> CFString {
    CFString::new(s)
}

/// An AX attribute value, as Rust sees it.
#[derive(Clone, Debug)]
pub enum Val {
    Str(String),
    Num(f64),
    Bool(bool),
    Point(CGPoint),
    Size(CGSize),
    Rect(CGRect),
    Range(CFRange),
    El(AXUIElement),
    Arr(Vec<Val>),
    /// The attribute is missing or unsupported: AX packs such errors into multi-attribute reads.
    Err(i32),
    Other,
}

impl Val {
    pub fn from_cf(v: &CFType) -> Val {
        let id = v.type_of();
        unsafe {
            if id == CFString::type_id() {
                return Val::Str(v.downcast::<CFString>().map(|s| s.to_string()).unwrap_or_default());
            }
            if id == CFBoolean::type_id() {
                return Val::Bool(v.downcast::<CFBoolean>().map(bool::from).unwrap_or(false));
            }
            if id == CFNumber::type_id() {
                return Val::Num(v.downcast::<CFNumber>().and_then(|n| n.to_f64()).unwrap_or(0.0));
            }
            if id == AXUIElementGetTypeID() {
                return Val::El(AXUIElement::wrap_under_get_rule(v.as_CFTypeRef() as AXUIElementRef));
            }
            if id == AXValueGetTypeID() {
                let r = v.as_CFTypeRef() as AXValueRef;
                return match AXValueGetType(r) {
                    kAXValueCGPointType => {
                        let mut p = CGPoint::default();
                        AXValueGetValue(r, kAXValueCGPointType, &mut p as *mut _ as *mut c_void);
                        Val::Point(p)
                    }
                    kAXValueCGSizeType => {
                        let mut p = CGSize::default();
                        AXValueGetValue(r, kAXValueCGSizeType, &mut p as *mut _ as *mut c_void);
                        Val::Size(p)
                    }
                    kAXValueCGRectType => {
                        let mut p = CGRect::default();
                        AXValueGetValue(r, kAXValueCGRectType, &mut p as *mut _ as *mut c_void);
                        Val::Rect(p)
                    }
                    kAXValueCFRangeType => {
                        let mut p = CFRange::default();
                        AXValueGetValue(r, kAXValueCFRangeType, &mut p as *mut _ as *mut c_void);
                        Val::Range(p)
                    }
                    kAXValueAXErrorType => {
                        let mut e: i32 = 0;
                        AXValueGetValue(r, kAXValueAXErrorType, &mut e as *mut _ as *mut c_void);
                        Val::Err(e)
                    }
                    _ => Val::Other,
                };
            }
            if id == CFArray::<CFType>::type_id() {
                let a: CFArray<CFType> = CFArray::wrap_under_get_rule(v.as_CFTypeRef() as CFArrayRef);
                return Val::Arr(a.iter().map(|x| Val::from_cf(&x)).collect());
            }
        }
        Val::Other
    }

    pub fn str(&self) -> Option<&str> {
        match self {
            Val::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn num(&self) -> Option<f64> {
        match self {
            Val::Num(n) => Some(*n),
            Val::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
            _ => None,
        }
    }
    pub fn bool(&self) -> Option<bool> {
        match self {
            Val::Bool(b) => Some(*b),
            Val::Num(n) => Some(*n != 0.0),
            _ => None,
        }
    }
    pub fn el(self) -> Option<AXUIElement> {
        match self {
            Val::El(e) => Some(e),
            _ => None,
        }
    }
    pub fn els(self) -> Vec<AXUIElement> {
        match self {
            Val::Arr(a) => a.into_iter().filter_map(Val::el).collect(),
            _ => vec![],
        }
    }
    /// A short text form for digests and receipts.
    pub fn text(&self) -> String {
        match self {
            Val::Str(s) => s.clone(),
            Val::Num(n) => {
                if n.fract() == 0.0 {
                    format!("{n:.0}")
                } else {
                    format!("{n:.4}")
                }
            }
            Val::Bool(b) => b.to_string(),
            Val::Range(r) => format!("{{{},{}}}", r.location, r.length),
            Val::Point(p) => format!("({:.0},{:.0})", p.x, p.y),
            Val::Size(s) => format!("{:.0}x{:.0}", s.width, s.height),
            _ => String::new(),
        }
    }
    pub fn is_present(&self) -> bool {
        !matches!(self, Val::Err(_) | Val::Other)
    }
}

pub fn ax_value_range(r: CFRange) -> CFType {
    unsafe {
        let v = AXValueCreate(kAXValueCFRangeType, &r as *const _ as *const c_void);
        CFType::wrap_under_create_rule(v as CFTypeRef)
    }
}

pub fn ax_value_point(p: CGPoint) -> CFType {
    unsafe {
        let v = AXValueCreate(kAXValueCGPointType, &p as *const _ as *const c_void);
        CFType::wrap_under_create_rule(v as CFTypeRef)
    }
}

/// Keep a raw CF reference alive: for values CF hands back under the get rule.
pub unsafe fn retain(r: CFTypeRef) -> CFTypeRef {
    CFRetain(r)
}
pub unsafe fn release(r: CFTypeRef) {
    CFRelease(r)
}

/// macOS `struct proc_bsdshortinfo` (`<sys/proc_info.h>`, flavor `PROC_PIDT_SHORTBSDINFO = 13`),
/// used only to walk up our own ancestor PIDs to report which app holds macOS permissions.
#[repr(C)]
#[derive(Default)]
pub struct ProcBsdShortInfo {
    pub pbsi_pid: u32,
    pub pbsi_ppid: u32,
    pub pbsi_pgid: u32,
    pub pbsi_status: u32,
    pub pbsi_comm: [u8; 16],
    pub pbsi_flags: u32,
    pub pbsi_uid: u32,
    pub pbsi_gid: u32,
    pub pbsi_ruid: u32,
    pub pbsi_rgid: u32,
    pub pbsi_svuid: u32,
    pub pbsi_svgid: u32,
    pub pbsi_rfu: u32,
}

pub const PROC_PIDT_SHORTBSDINFO: i32 = 13;

extern "C" {
    pub fn getpid() -> i32;
    pub fn proc_pidinfo(pid: i32, flavor: i32, arg: u64, buffer: *mut c_void, buffersize: i32) -> i32;
}
pub fn type_id_of(r: CFTypeRef) -> CFTypeID {
    unsafe { CFGetTypeID(r) }
}
