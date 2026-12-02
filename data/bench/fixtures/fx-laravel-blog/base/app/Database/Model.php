<?php

namespace App\Database;

use App\Exceptions\ModelNotFoundException;

/**
 * A tiny Eloquent-like active record. Model events: creating, created, updating, updated, saving, saved, deleting,
 * deleted — register them in a static booted() method (e.g. static::creating(fn (Post $p) => ...)).
 *
 * @method static Builder where(string $column, mixed $operator = null, mixed $value = null)
 * @method static Builder whereNull(string $column)
 * @method static Builder whereNotNull(string $column)
 * @method static Builder whereIn(string $column, array $values)
 * @method static Builder orderBy(string $column, string $direction = 'asc')
 * @method static Builder latest(string $column = 'created_at')
 * @method static Builder oldest(string $column = 'created_at')
 * @method static Builder withTrashed()
 * @method static Builder onlyTrashed()
 */
abstract class Model implements \JsonSerializable
{
    protected static string $table = '';
    /** maintain created_at / updated_at */
    protected static bool $timestamps = true;

    /** @var array<string, mixed> */
    protected array $attributes = [];
    /** @var array<string, mixed> */
    protected array $original = [];
    public bool $exists = false;

    /** @var array<class-string, bool> */
    private static array $booted = [];
    /** @var array<class-string, array<string, list<callable>>> */
    private static array $hooks = [];

    /** @param array<string, mixed> $attributes */
    public function __construct(array $attributes = [])
    {
        static::bootIfNotBooted();
        $this->fill($attributes);
    }

    protected static function bootIfNotBooted(): void
    {
        if (!isset(self::$booted[static::class])) {
            self::$booted[static::class] = true;
            static::booted();
        }
    }

    protected static function booted(): void
    {
    }

    private static function on(string $event, callable $callback): void
    {
        self::$hooks[static::class][$event][] = $callback;
    }

    public static function creating(callable $cb): void { static::on('creating', $cb); }
    public static function created(callable $cb): void { static::on('created', $cb); }
    public static function updating(callable $cb): void { static::on('updating', $cb); }
    public static function updated(callable $cb): void { static::on('updated', $cb); }
    public static function saving(callable $cb): void { static::on('saving', $cb); }
    public static function saved(callable $cb): void { static::on('saved', $cb); }
    public static function deleting(callable $cb): void { static::on('deleting', $cb); }
    public static function deleted(callable $cb): void { static::on('deleted', $cb); }

    /** A listener returning false cancels creating / updating / saving / deleting. */
    protected function fireModelEvent(string $event): bool
    {
        foreach (self::$hooks[static::class][$event] ?? [] as $cb) {
            if ($cb($this) === false) {
                return false;
            }
        }
        return true;
    }

    public static function table(): string
    {
        return static::$table;
    }

    public static function usesSoftDeletes(): bool
    {
        $traits = [];
        for ($c = static::class; $c; $c = get_parent_class($c)) {
            $traits += class_uses($c) ?: [];
        }
        return isset($traits[SoftDeletes::class]);
    }

    // ------------------------------------------------------------------------------------------- attributes
    /** @param array<string, mixed> $attributes */
    public function fill(array $attributes): static
    {
        foreach ($attributes as $k => $v) {
            $this->attributes[$k] = $v;
        }
        return $this;
    }

    /** @param array<string, mixed> $row */
    public function setRawAttributes(array $row, bool $sync = false): static
    {
        $this->attributes = $row;
        if ($sync) {
            $this->original = $row;
        }
        return $this;
    }

    public function getAttribute(string $key): mixed
    {
        return $this->attributes[$key] ?? null;
    }

    public function __get(string $key): mixed
    {
        return $this->getAttribute($key);
    }

    public function __set(string $key, mixed $value): void
    {
        $this->attributes[$key] = $value;
    }

    public function __isset(string $key): bool
    {
        return isset($this->attributes[$key]);
    }

    /** @return array<string, mixed> */
    public function getDirty(): array
    {
        $dirty = [];
        foreach ($this->attributes as $k => $v) {
            if (!array_key_exists($k, $this->original) || $this->original[$k] !== $v) {
                $dirty[$k] = $v;
            }
        }
        return $dirty;
    }

    public function isDirty(?string $key = null): bool
    {
        return $key === null ? $this->getDirty() !== [] : array_key_exists($key, $this->getDirty());
    }

    public function getOriginal(string $key): mixed
    {
        return $this->original[$key] ?? null;
    }

    /** @return array<string, mixed> */
    public function toArray(): array
    {
        return $this->attributes;
    }

    public function jsonSerialize(): mixed
    {
        return $this->toArray();
    }

    // ------------------------------------------------------------------------------------------- queries
    public static function query(): Builder
    {
        static::bootIfNotBooted();
        return new Builder(static::class);
    }

    /** @param list<mixed> $arguments */
    public static function __callStatic(string $method, array $arguments): mixed
    {
        return static::query()->{$method}(...$arguments);
    }

    public static function find(int|string|null $id): ?static
    {
        return $id === null ? null : static::query()->where('id', $id)->first();
    }

    public static function findOrFail(int|string|null $id): static
    {
        return static::find($id) ?? throw new ModelNotFoundException(static::class . " [$id] not found");
    }

    /** @return list<static> */
    public static function all(): array
    {
        return static::query()->get();
    }

    /** @param array<string, mixed> $attributes */
    public static function create(array $attributes): static
    {
        $model = new static($attributes);
        $model->save();
        return $model;
    }

    // ------------------------------------------------------------------------------------------- persistence
    public function save(): bool
    {
        if (!$this->fireModelEvent('saving')) {
            return false;
        }
        $now = now();
        if ($this->exists) {
            if (!$this->fireModelEvent('updating')) {
                return false;
            }
            $dirty = $this->getDirty();
            if ($dirty !== []) {
                if (static::$timestamps && !array_key_exists('updated_at', $dirty)) {
                    $this->attributes['updated_at'] = $dirty['updated_at'] = $now;
                }
                $sets = implode(', ', array_map(static fn ($c) => "$c = ?", array_keys($dirty)));
                DB::affecting('UPDATE ' . static::table() . " SET $sets WHERE id = ?", [...array_values($dirty), $this->attributes['id']]);
            }
            $this->fireModelEvent('updated');
        } else {
            if (!$this->fireModelEvent('creating')) {
                return false;
            }
            if (static::$timestamps) {
                $this->attributes['created_at'] ??= $now;
                $this->attributes['updated_at'] ??= $now;
            }
            $cols = array_keys($this->attributes);
            $id = DB::insert(
                'INSERT INTO ' . static::table() . ' (' . implode(', ', $cols) . ') VALUES (' . implode(', ', array_fill(0, count($cols), '?')) . ')',
                array_values($this->attributes),
            );
            $this->attributes['id'] ??= $id;
            $this->exists = true;
            $this->fireModelEvent('created');
        }
        $this->original = $this->attributes;
        $this->fireModelEvent('saved');
        return true;
    }

    /** @param array<string, mixed> $attributes */
    public function update(array $attributes): bool
    {
        return $this->fill($attributes)->save();
    }

    public function delete(): bool
    {
        if (!$this->exists || !$this->fireModelEvent('deleting')) {
            return false;
        }
        if (static::usesSoftDeletes()) {
            $this->attributes['deleted_at'] = $this->original['deleted_at'] = now();
            DB::affecting('UPDATE ' . static::table() . ' SET deleted_at = ? WHERE id = ?', [$this->attributes['deleted_at'], $this->id]);
        } else {
            DB::affecting('DELETE FROM ' . static::table() . ' WHERE id = ?', [$this->id]);
            $this->exists = false;
        }
        $this->fireModelEvent('deleted');
        return true;
    }

    public function forceDelete(): bool
    {
        DB::affecting('DELETE FROM ' . static::table() . ' WHERE id = ?', [$this->id]);
        $this->exists = false;
        return true;
    }

    public function restore(): bool
    {
        $this->attributes['deleted_at'] = $this->original['deleted_at'] = null;
        DB::affecting('UPDATE ' . static::table() . ' SET deleted_at = NULL WHERE id = ?', [$this->id]);
        return true;
    }

    public function trashed(): bool
    {
        return ($this->attributes['deleted_at'] ?? null) !== null;
    }

    public function fresh(): ?static
    {
        return static::query()->withTrashed()->where('id', $this->id)->first();
    }
}
