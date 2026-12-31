/** The code of a failed system call (`ENOENT`, `EEXIST`, …); undefined for any other error. */
export const errorCode = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined);
