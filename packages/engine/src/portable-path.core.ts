/**
 * Engine-owned relative paths (bundle entries, vault refs) are POSIX-form
 * on the wire and materialize on every supported filesystem. A path is portable only when
 * no segment is a Windows device name, ends in a dot, or carries a
 * character Windows forbids in file names (`:` also opens an NTFS
 * alternate data stream). Case-folded duplicates collide on
 * case-insensitive filesystems, so uniqueness is judged folded.
 */
const WINDOWS_DEVICE_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const WINDOWS_FORBIDDEN_CHARS_RE = /[<>:"|?*]/;

export const isPortableRelativePathCore = (path: string): boolean =>
  path
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.endsWith(".") &&
        !WINDOWS_FORBIDDEN_CHARS_RE.test(segment) &&
        !WINDOWS_DEVICE_STEM_RE.test(segment.split(".")[0] ?? ""),
    );

export const pathFoldKeyCore = (path: string): string => path.toLowerCase();
