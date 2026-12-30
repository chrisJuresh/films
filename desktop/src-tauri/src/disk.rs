//! Files that are filled in out of order, and may have parts freed again.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

/// Open a file to fill in, creating it if need be. On Windows no other program can write
/// to it meanwhile, but it can be renamed and deleted while it's open.
pub fn open(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ_DELETE: u32 = 1 | 4;
        options.share_mode(FILE_SHARE_READ_DELETE);
    }
    options.open(path)
}

#[cfg(windows)]
mod system {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::FileExt;
    use std::os::windows::io::AsRawHandle;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows_sys::Win32::System::Ioctl::{
        FILE_ZERO_DATA_INFORMATION, FSCTL_SET_SPARSE, FSCTL_SET_ZERO_DATA,
    };
    use windows_sys::Win32::System::IO::DeviceIoControl;

    pub fn read_at(file: &File, buffer: &mut [u8], at: u64) -> io::Result<usize> {
        file.seek_read(buffer, at)
    }

    pub fn write_at(file: &File, mut bytes: &[u8], mut at: u64) -> io::Result<()> {
        while !bytes.is_empty() {
            let n = file.seek_write(bytes, at)?;
            if n == 0 {
                return Err(io::ErrorKind::WriteZero.into());
            }
            bytes = &bytes[n..];
            at += n as u64;
        }
        Ok(())
    }

    fn control(file: &File, code: u32, input: *const (), size: usize) -> io::Result<()> {
        let mut returned = 0;
        // SAFETY: `input` is null or points to `size` bytes that outlive this call, which
        // doesn't return before it is done because the file isn't opened for overlapped use.
        let done = unsafe {
            DeviceIoControl(
                file.as_raw_handle(),
                code,
                input.cast(),
                size as u32,
                null_mut(),
                0,
                &mut returned,
                null_mut(),
            )
        };
        if done == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn allow_gaps(file: &File, _: &Path) -> bool {
        control(file, FSCTL_SET_SPARSE, null(), 0).is_ok()
    }

    /// Give back the space `start..end` takes up.
    pub fn free(file: &File, start: u64, end: u64) -> io::Result<()> {
        let range = FILE_ZERO_DATA_INFORMATION {
            FileOffset: start as i64,
            BeyondFinalZero: end as i64,
        };
        let input = (&raw const range).cast();
        control(file, FSCTL_SET_ZERO_DATA, input, size_of_val(&range))
    }

    /// Free space for this user on the drive a folder is on.
    pub fn space(dir: &Path) -> io::Result<u64> {
        let dir: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
        let mut space = 0;
        // SAFETY: `dir` ends in a zero, and the other two results may be left out.
        if unsafe { GetDiskFreeSpaceExW(dir.as_ptr(), &mut space, null_mut(), null_mut()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(space)
    }
}

#[cfg(unix)]
mod system {
    use super::*;
    use std::ffi::CString;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::FileExt;

    pub fn read_at(file: &File, buffer: &mut [u8], at: u64) -> io::Result<usize> {
        file.read_at(buffer, at)
    }

    pub fn write_at(file: &File, bytes: &[u8], at: u64) -> io::Result<()> {
        file.write_all_at(bytes, at)
    }

    /// Every file can have gaps here, if the drive knows them (exFAT doesn't). To find out,
    /// make a small file that is nothing but a gap and see whether that takes space.
    pub fn allow_gaps(_: &File, path: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        const SIZE: u64 = 1 << 20;
        let test = path.with_extension("gap");
        let used = File::create(&test).and_then(|file| {
            file.set_len(SIZE)?;
            Ok(file.metadata()?.blocks() * 512)
        });
        let _ = std::fs::remove_file(test);
        used.is_ok_and(|used| used < SIZE / 2)
    }

    /// Give back the space `start..end` takes up.
    pub fn free(file: &File, start: u64, end: u64) -> io::Result<()> {
        let file = file.as_raw_fd();
        #[cfg(target_os = "macos")]
        // SAFETY: the call only reads `hole`, which outlives it.
        let result = unsafe {
            const BLOCK: u64 = 4096; // it only takes whole blocks
            let (start, end) = (start.next_multiple_of(BLOCK), end / BLOCK * BLOCK);
            if start >= end {
                return Ok(());
            }
            let hole = libc::fpunchhole_t {
                fp_flags: 0,
                reserved: 0,
                fp_offset: start as libc::off_t,
                fp_length: (end - start) as libc::off_t,
            };
            libc::fcntl(file, libc::F_PUNCHHOLE, &hole)
        };
        #[cfg(not(target_os = "macos"))]
        // SAFETY: only takes numbers.
        let result = unsafe {
            libc::fallocate(
                file,
                libc::FALLOC_FL_PUNCH_HOLE | libc::FALLOC_FL_KEEP_SIZE,
                start as libc::off_t,
                (end - start) as libc::off_t,
            )
        };
        if result == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Free space for this user on the drive a folder is on.
    #[allow(clippy::unnecessary_cast)] // these numbers differ in size between systems
    pub fn space(dir: &Path) -> io::Result<u64> {
        let dir = CString::new(dir.as_os_str().as_bytes())?;
        // SAFETY: `dir` ends in a zero, and all zeros is a valid statvfs to be filled in.
        let info = unsafe {
            let mut info: libc::statvfs = std::mem::zeroed();
            if libc::statvfs(dir.as_ptr(), &mut info) != 0 {
                return Err(io::Error::last_os_error());
            }
            info
        };
        Ok(info.f_bavail as u64 * info.f_frsize as u64)
    }
}

pub use system::{free, read_at, space, write_at};

/// Let the file at `path` have gaps that take no space. False if this drive can't, and then
/// writing far into a new file first fills everything before it with zeros.
pub fn allow_gaps(file: &File, path: &Path) -> bool {
    !is_stand_in(path) && system::allow_gaps(file, path)
}

/// Fails if the new place is on another drive.
pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    if is_stand_in(to) {
        return Err(io::ErrorKind::CrossesDevices.into());
    }
    std::fs::rename(from, to)
}

/// Tests use a folder with this name as if it were another drive, without gaps.
fn is_stand_in(path: &Path) -> bool {
    cfg!(test) && path.to_string_lossy().contains("no-gaps")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::TempDir;

    #[test]
    fn gaps_take_no_space() {
        let dir = TempDir::new();
        let before = space(&dir.path("")).unwrap();
        let path = dir.path("film");
        let file = open(&path).unwrap();
        assert!(allow_gaps(&file, &path));
        assert_eq!(std::fs::read_dir(dir.path("")).unwrap().count(), 1);
        let far = 60_000_000_000;
        write_at(&file, b"end", far).unwrap();
        write_at(&file, &vec![7; 8 << 20], 0).unwrap();
        file.sync_all().unwrap();
        let used = before.saturating_sub(space(&dir.path("")).unwrap());
        assert!(used < 5_000_000_000, "used {used}");

        free(&file, 1 << 20, 7 << 20).unwrap();
        let mut buffer = [9; 3];
        let mut read = |at| {
            assert_eq!(read_at(&file, &mut buffer, at).unwrap(), 3);
            buffer
        };
        assert_eq!(read(far), *b"end");
        assert_eq!(read(0), [7; 3]);
        assert_eq!(read(3 << 20), [0; 3]);
        assert_eq!(read(7 << 20), [7; 3]);
    }

    #[test]
    fn can_be_renamed_and_deleted_while_open() {
        let dir = TempDir::new();
        let file = open(&dir.path("a")).unwrap();
        write_at(&file, b"film", 0).unwrap();
        std::fs::rename(dir.path("a"), dir.path("b")).unwrap();
        assert_eq!(std::fs::read(dir.path("b")).unwrap(), b"film");
        #[cfg(windows)]
        assert!(open(&dir.path("b")).is_err(), "another app can't write");
        std::fs::remove_file(dir.path("b")).unwrap();
        assert!(!dir.path("b").exists());
        let mut buffer = [0; 4];
        read_at(&file, &mut buffer, 0).unwrap();
        assert_eq!(&buffer, b"film");
    }

    /// Needs a folder on an exFAT or FAT drive in FILMS_TEST_NO_GAPS_DRIVE.
    #[test]
    fn notices_a_drive_without_gaps() {
        let Some(root) = std::env::var_os("FILMS_TEST_NO_GAPS_DRIVE") else {
            return;
        };
        let dir = TempDir::new_in(Path::new(&root));
        let path = dir.path("film");
        assert!(!allow_gaps(&open(&path).unwrap(), &path));
    }
}
