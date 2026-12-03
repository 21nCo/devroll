"""POSIX operations Node's fs API does not expose."""

import ctypes
import errno
import fcntl
import os
import sys


def publish(source, destination):
    libc = ctypes.CDLL(None, use_errno=True)
    source, destination = os.fsencode(source), os.fsencode(destination)
    if sys.platform == "darwin":
        result = libc.renamex_np(source, destination, 0x04)  # RENAME_EXCL
    else:
        result = libc.renameat2(-100, source, -100, destination, 1)  # AT_FDCWD, RENAME_NOREPLACE
    if result != 0:
        raise OSError(ctypes.get_errno(), "Could not publish capture", os.fsdecode(destination))


try:
    if sys.argv[1] == "reserve":
        # FD 3 shares the Node parent's open file description. The lock lasts
        # until the parent closes its descriptor, including on process exit.
        try:
            fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(2)
    else:
        publish(*sys.argv[2:])
except OSError as error:
    if error.errno == errno.EEXIST:
        sys.exit(2)
    sys.exit(str(error))
