"""Publish a staged media directory with an atomic no-replace rename."""

import ctypes
import errno
import os
import sys

libc = ctypes.CDLL(None, use_errno=True)
mac = sys.platform == "darwin"
rename = libc.renamex_np if mac else libc.renameat2

if sys.argv[1:] == ["--check"]:
    sys.exit(0)

source, destination = (os.fsencode(arg) for arg in sys.argv[1:])
if mac:
    result = rename(source, destination, 4)  # RENAME_EXCL
else:
    result = rename(-100, source, -100, destination, 1)  # AT_FDCWD, RENAME_NOREPLACE
if result != 0:
    error = ctypes.get_errno()
    if error == errno.EEXIST:
        sys.exit(2)
    sys.exit(os.strerror(error))
