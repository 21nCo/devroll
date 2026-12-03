"""Publish a staged media directory with an atomic no-replace rename."""

import ctypes
import errno
import os
import sys

libc = ctypes.CDLL(None, use_errno=True)
source, destination = (os.fsencode(arg) for arg in sys.argv[1:])
if sys.platform == "darwin":
    result = libc.renamex_np(source, destination, 4)  # RENAME_EXCL
else:
    result = libc.renameat2(-100, source, -100, destination, 1)  # AT_FDCWD, RENAME_NOREPLACE

if result != 0:
    error = ctypes.get_errno()
    if error == errno.EEXIST:
        sys.exit(2)
    sys.exit(os.strerror(error))
