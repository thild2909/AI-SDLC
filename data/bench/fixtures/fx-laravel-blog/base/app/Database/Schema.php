<?php

namespace App\Database;

/** Introspection helpers (migrations themselves are written in SQL via DB::statement). */
final class Schema
{
    public static function hasTable(string $table): bool
    {
        return (bool) DB::scalar("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?", [$table]);
    }

    /** @return list<string> */
    public static function columns(string $table): array
    {
        return array_column(DB::select('PRAGMA table_info(' . self::quote($table) . ')'), 'name');
    }

    public static function hasColumn(string $table, string $column): bool
    {
        return in_array($column, self::columns($table), true);
    }

    /** @return list<string> index names of $table */
    public static function indexes(string $table): array
    {
        return array_column(DB::select('PRAGMA index_list(' . self::quote($table) . ')'), 'name');
    }

    /** @return list<string> columns of index $index, in key order */
    public static function indexColumns(string $index): array
    {
        return array_column(DB::select('PRAGMA index_info(' . self::quote($index) . ')'), 'name');
    }

    /** @return list<string> */
    public static function tables(): array
    {
        return array_column(DB::select("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"), 'name');
    }

    private static function quote(string $name): string
    {
        return '"' . str_replace('"', '""', $name) . '"';
    }
}
