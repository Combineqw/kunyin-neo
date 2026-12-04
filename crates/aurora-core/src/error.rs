//! 统一错误类型。
//!
//! 约定（tasks/R2-1.md）：关键路径禁裸 unwrap，一律走 Result。
//! 宿主适配层将此错误转成各自的错误类型。

use std::fmt;
use std::path::Path;

/// Shared core error type; adapters translate it at their host boundary.
///
/// Hand-written formatting keeps the core dependency surface small.
#[derive(Debug)]
pub enum AuroraError {
    /// 目录遍历失败（权限、路径不存在等）
    WalkFailed { path: String, reason: String },
    /// 音频标签解析失败（损坏文件、不支持的容器）
    TagParseFailed { path: String, reason: String },
    /// 下载临时文件读写/提交失败（磁盘满、无权限、rename 被占用等）
    DownloadFailed { path: String, reason: String },
    /// 设置文件读写失败（磁盘满、无权限、rename 被占用等）
    SettingsFailed { path: String, reason: String },
    /// 文本编码无法识别（既非 UTF-8 也非带 BOM 的 UTF-16）
    EncodingFailed { path: String, reason: String },
    /// 入参不合法（空路径、目标不是目录等）
    InvalidInput(String),
    /// JSON 序列化失败
    Serialize(String),
}

impl AuroraError {
    /// 构造遍历失败错误。
    pub fn walk(path: impl AsRef<Path>, reason: impl fmt::Display) -> Self {
        Self::WalkFailed {
            path: path.as_ref().display().to_string(),
            reason: reason.to_string(),
        }
    }

    /// 构造标签解析失败错误。
    ///
    /// 只留给 `metadata.rs`：下载与设置 IO 各有专属变体，否则磁盘满、无权限
    /// 会被显示成「音频标签解析失败」，把用户引到完全无关的排查方向。
    pub fn tag(path: impl AsRef<Path>, reason: impl fmt::Display) -> Self {
        Self::TagParseFailed {
            path: path.as_ref().display().to_string(),
            reason: reason.to_string(),
        }
    }

    /// 构造下载失败错误。
    pub fn download(path: impl AsRef<Path>, reason: impl fmt::Display) -> Self {
        Self::DownloadFailed {
            path: path.as_ref().display().to_string(),
            reason: reason.to_string(),
        }
    }

    /// 构建设置文件读写失败错误。
    pub fn settings(path: impl AsRef<Path>, reason: impl fmt::Display) -> Self {
        Self::SettingsFailed {
            path: path.as_ref().display().to_string(),
            reason: reason.to_string(),
        }
    }

    /// 构造文本编码无法识别错误。
    pub fn encoding(path: impl AsRef<Path>, reason: impl fmt::Display) -> Self {
        Self::EncodingFailed {
            path: path.as_ref().display().to_string(),
            reason: reason.to_string(),
        }
    }
}

impl fmt::Display for AuroraError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WalkFailed { path, reason } => {
                write!(f, "目录遍历失败：{path}（{reason}）")
            }
            Self::TagParseFailed { path, reason } => {
                write!(f, "音频标签解析失败：{path}（{reason}）")
            }
            Self::DownloadFailed { path, reason } => write!(f, "下载失败：{path}（{reason}）"),
            Self::SettingsFailed { path, reason } => {
                write!(f, "设置文件读写失败：{path}（{reason}）")
            }
            Self::EncodingFailed { path, reason } => {
                write!(f, "文本编码无法识别：{path}（{reason}）")
            }
            Self::InvalidInput(msg) => write!(f, "入参不合法：{msg}"),
            Self::Serialize(msg) => write!(f, "JSON 序列化失败：{msg}"),
        }
    }
}

impl std::error::Error for AuroraError {}

impl From<serde_json::Error> for AuroraError {
    fn from(e: serde_json::Error) -> Self {
        Self::Serialize(e.to_string())
    }
}

/// 模块内部统一 Result。
pub type Result<T> = std::result::Result<T, AuroraError>;
