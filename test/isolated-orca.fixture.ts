// Worker tests use host mocks, never the real host's CLI shim.
delete process.env.ORCA_USER_DATA_PATH
