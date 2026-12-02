<?php

namespace App\Database;

/**
 * Runs database/migrations/*.php in filename order; tracks them in the `migrations` table with batch numbers.
 * rollback(steps: N) rolls back the last N migrations; rollback() the last batch.
 */
final class Migrator
{
    private string $dir;
    /** @var \Closure(string): void */
    private \Closure $out;

    public function __construct(?string $dir = null, ?callable $output = null)
    {
        $this->dir = $dir ?? BASE_PATH . '/database/migrations';
        $this->out = $output !== null ? \Closure::fromCallable($output) : static function (string $line): void {
        };
    }

    private function ensureTable(): void
    {
        DB::statement('CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT NOT NULL UNIQUE, batch INTEGER NOT NULL)');
    }

    /** @return list<string> migration names (file basenames without .php), sorted */
    public function files(): array
    {
        $names = array_map(static fn ($f) => basename($f, '.php'), glob($this->dir . '/*.php') ?: []);
        sort($names, SORT_STRING);
        return $names;
    }

    /** @return list<string> */
    public function ran(): array
    {
        $this->ensureTable();
        return array_column(DB::select('SELECT migration FROM migrations ORDER BY id'), 'migration');
    }

    private function load(string $name): Migration
    {
        $migration = require $this->dir . '/' . $name . '.php';
        if (!$migration instanceof Migration) {
            throw new \RuntimeException("Migration [$name] must return an instance of " . Migration::class);
        }
        return $migration;
    }

    /**
     * Runs pending migrations (optionally only those accepted by $filter) as one new batch.
     * @param (callable(string): bool)|null $filter
     * @return list<string> the names that ran
     */
    public function run(?callable $filter = null): array
    {
        $ran = $this->ran();
        $pending = array_values(array_filter($this->files(), static fn ($n) => !in_array($n, $ran, true) && ($filter === null || $filter($n))));
        if ($pending === []) {
            ($this->out)('Nothing to migrate.');
            return [];
        }
        $batch = (int) DB::scalar('SELECT coalesce(max(batch), 0) FROM migrations') + 1;
        foreach ($pending as $name) {
            $migration = $this->load($name);
            DB::transaction(static function () use ($migration, $name, $batch): void {
                $migration->up();
                DB::insert('INSERT INTO migrations (migration, batch) VALUES (?, ?)', [$name, $batch]);
            });
            ($this->out)("Migrated:  $name");
        }
        return $pending;
    }

    /** @return list<string> the names rolled back */
    public function rollback(?int $steps = null): array
    {
        $this->ensureTable();
        if ($steps !== null) {
            $rows = DB::select('SELECT migration FROM migrations ORDER BY id DESC LIMIT ?', [$steps]);
        } else {
            $rows = DB::select('SELECT migration FROM migrations WHERE batch = (SELECT max(batch) FROM migrations) ORDER BY id DESC');
        }
        $done = [];
        foreach (array_column($rows, 'migration') as $name) {
            if (!is_file($this->dir . '/' . $name . '.php')) {
                throw new \RuntimeException("Migration file for [$name] not found");
            }
            $migration = $this->load($name);
            DB::transaction(static function () use ($migration, $name): void {
                $migration->down();
                DB::affecting('DELETE FROM migrations WHERE migration = ?', [$name]);
            });
            ($this->out)("Rolled back:  $name");
            $done[] = $name;
        }
        if ($done === []) {
            ($this->out)('Nothing to rollback.');
        }
        return $done;
    }

    /** @return list<string> */
    public function reset(): array
    {
        return $this->rollback(PHP_INT_MAX);
    }

    /** Drops every table, then runs all migrations. */
    public function fresh(): array
    {
        DB::statement('PRAGMA foreign_keys = OFF');
        foreach (Schema::tables() as $table) {
            DB::statement('DROP TABLE IF EXISTS "' . $table . '"');
        }
        DB::statement('PRAGMA foreign_keys = ON');
        ($this->out)('Dropped all tables.');
        return $this->run();
    }
}
