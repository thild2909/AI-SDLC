package db

// func Fake() {} in a comment must not count
type DB struct{ dsn string }

func Open(dsn string) *DB { return &DB{dsn: dsn} }

func (d *DB) Ping() error { return nil }
