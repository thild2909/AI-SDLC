<?php

namespace App\Database;

/**
 * The single pdo_sqlite connection. Path: env DB_DATABASE (a file path or ":memory:"), default
 * database/database.sqlite (created on first use).
 */
final class DB
{
    private static ?\PDO $pdo = null;
    private static bool $logging = false;
    /** @var list<array{query: string, bindings: list<mixed>}> */
    private static array $log = [];
    private static int $depth = 0;

    public static function connect(?string $path = null): \PDO
    {
        $path ??= self::defaultPath();
        if ($path !== ':memory:' && !is_file($path)) {
            if (!is_dir(dirname($path))) {
                mkdir(dirname($path), 0777, true);
            }
            touch($path);
        }
        $pdo = new \PDO('sqlite:' . $path, null, null, [
            \PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION,
            \PDO::ATTR_DEFAULT_FETCH_MODE => \PDO::FETCH_ASSOC,
            \PDO::ATTR_TIMEOUT => 30,
        ]);
        $pdo->exec('PRAGMA foreign_keys = ON');
        self::$pdo = $pdo;
        self::$depth = 0;
        return $pdo;
    }

    public static function defaultPath(): string
    {
        $env = getenv('DB_DATABASE');
        return $env !== false && $env !== '' ? $env : BASE_PATH . '/database/database.sqlite';
    }

    public static function pdo(): \PDO
    {
        return self::$pdo ?? self::connect();
    }

    public static function disconnect(): void
    {
        self::$pdo = null;
        self::$depth = 0;
    }

    /** @param list<mixed> $bindings */
    private static function run(string $sql, array $bindings): \PDOStatement
    {
        if (self::$logging) {
            self::$log[] = ['query' => $sql, 'bindings' => $bindings];
        }
        try {
            $stmt = self::pdo()->prepare($sql);
            foreach (array_values($bindings) as $i => $value) {
                if ($value instanceof \Stringable) {
                    $value = (string) $value;
                }
                $type = match (true) {
                    is_int($value), is_bool($value) => \PDO::PARAM_INT,
                    $value === null => \PDO::PARAM_NULL,
                    default => \PDO::PARAM_STR,
                };
                $stmt->bindValue($i + 1, is_bool($value) ? (int) $value : $value, $type);
            }
            $stmt->execute();
            return $stmt;
        } catch (\PDOException $e) {
            if ($e->getCode() === '23000' && str_contains($e->getMessage(), 'UNIQUE constraint failed')) {
                throw new UniqueConstraintViolationException($sql, $bindings, $e);
            }
            throw new QueryException($sql, $bindings, $e);
        }
    }

    /** @param list<mixed> $bindings @return list<array<string, mixed>> */
    public static function select(string $sql, array $bindings = []): array
    {
        return self::run($sql, $bindings)->fetchAll();
    }

    /** @param list<mixed> $bindings */
    public static function scalar(string $sql, array $bindings = []): mixed
    {
        $v = self::run($sql, $bindings)->fetchColumn();
        return $v === false ? null : $v;
    }

    /** @param list<mixed> $bindings @return int the last insert id */
    public static function insert(string $sql, array $bindings = []): int
    {
        self::run($sql, $bindings);
        return (int) self::pdo()->lastInsertId();
    }

    /** @param list<mixed> $bindings @return int affected rows */
    public static function affecting(string $sql, array $bindings = []): int
    {
        return self::run($sql, $bindings)->rowCount();
    }

    /** DDL / any statement. @param list<mixed> $bindings */
    public static function statement(string $sql, array $bindings = []): bool
    {
        self::run($sql, $bindings);
        return true;
    }

    /**
     * Runs $callback in a transaction (nested calls join the outer one). $immediate takes SQLite's write lock up
     * front (BEGIN IMMEDIATE), serialising concurrent writers across processes.
     */
    public static function transaction(callable $callback, bool $immediate = false): mixed
    {
        if (self::$depth > 0) {
            self::$depth++;
            try {
                return $callback();
            } finally {
                self::$depth--;
            }
        }
        self::pdo()->exec($immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
        self::$depth = 1;
        try {
            $result = $callback();
            self::pdo()->exec('COMMIT');
            return $result;
        } catch (\Throwable $e) {
            self::pdo()->exec('ROLLBACK');
            throw $e;
        } finally {
            self::$depth = 0;
        }
    }

    public static function enableQueryLog(): void
    {
        self::$logging = true;
        self::$log = [];
    }

    public static function disableQueryLog(): void
    {
        self::$logging = false;
    }

    /** @return list<array{query: string, bindings: list<mixed>}> */
    public static function getQueryLog(): array
    {
        return self::$log;
    }
}
