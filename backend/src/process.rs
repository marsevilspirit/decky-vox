use std::io;
use std::process::{Child, Command};
use std::time::Duration;
use wait_timeout::ChildExt;

pub fn isolate_process(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Safety: only async-signal-safe libc functions are called between fork and exec.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                #[cfg(target_os = "linux")]
                {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == -1 {
                        return Err(io::Error::last_os_error());
                    }
                    // The parent may have exited between fork and prctl, in
                    // which case the signal edge has already been missed.
                    if libc::getppid() == 1 {
                        return Err(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            "core exited before child parent-death monitoring was installed",
                        ));
                    }
                }
                Ok(())
            });
        }
    }
}

pub fn restore_host_library_path(command: &mut Command) {
    if let Some(original) = std::env::var_os("LD_LIBRARY_PATH_ORIG") {
        command.env("LD_LIBRARY_PATH", original);
    } else {
        command.env_remove("LD_LIBRARY_PATH");
    }
    command.env_remove("LD_LIBRARY_PATH_ORIG");
}

pub fn stop_child_group(child: &mut Child, timeout: Duration) -> io::Result<()> {
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    signal_group(child.id(), libc::SIGINT);
    if child.wait_timeout(timeout)?.is_none() {
        signal_group(child.id(), libc::SIGKILL);
        let _ = child.wait();
    }
    Ok(())
}

fn signal_group(pid: u32, signal: libc::c_int) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(pid as libc::pid_t), signal);
    }
    #[cfg(not(unix))]
    let _ = (pid, signal);
}
