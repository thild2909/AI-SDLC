<?php

namespace App\Database;

/** Fluent SELECT / UPDATE / DELETE builder for one model class. */
final class Builder
{
    /** @var list<string> */
    private array $wheres = [];
    /** @var list<mixed> */
    private array $bindings = [];
    /** @var list<string> */
    private array $orders = [];
    private ?int $limit = null;
    private ?int $offset = null;
    private string $trashed = 'without';

    /** @param class-string<Model> $model */
    public function __construct(private readonly string $model)
    {
    }

    public function where(string $column, mixed $operator = null, mixed $value = null): self
    {
        if (func_num_args() === 2) {
            [$operator, $value] = ['=', $operator];
        }
        $operator = strtoupper((string) $operator);
        if (!in_array($operator, ['=', '<>', '!=', '<', '<=', '>', '>=', 'LIKE', 'NOT LIKE'], true)) {
            throw new \InvalidArgumentException("Unsupported operator [$operator]");
        }
        if ($value === null) {
            return $operator === '=' ? $this->whereNull($column) : $this->whereNotNull($column);
        }
        $this->wheres[] = "$column $operator ?";
        $this->bindings[] = $value;
        return $this;
    }

    public function whereNull(string $column): self
    {
        $this->wheres[] = "$column IS NULL";
        return $this;
    }

    public function whereNotNull(string $column): self
    {
        $this->wheres[] = "$column IS NOT NULL";
        return $this;
    }

    /** @param list<mixed> $values */
    public function whereIn(string $column, array $values): self
    {
        if ($values === []) {
            $this->wheres[] = '0 = 1';
            return $this;
        }
        $this->wheres[] = "$column IN (" . implode(', ', array_fill(0, count($values), '?')) . ')';
        array_push($this->bindings, ...array_values($values));
        return $this;
    }

    /** @param list<mixed> $bindings */
    public function whereRaw(string $sql, array $bindings = []): self
    {
        $this->wheres[] = "($sql)";
        array_push($this->bindings, ...$bindings);
        return $this;
    }

    public function orderBy(string $column, string $direction = 'asc'): self
    {
        $direction = strtolower($direction) === 'desc' ? 'DESC' : 'ASC';
        $this->orders[] = "$column $direction";
        return $this;
    }

    public function latest(string $column = 'created_at'): self
    {
        return $this->orderBy($column, 'desc');
    }

    public function oldest(string $column = 'created_at'): self
    {
        return $this->orderBy($column, 'asc');
    }

    public function limit(int $n): self
    {
        $this->limit = $n;
        return $this;
    }

    public function take(int $n): self
    {
        return $this->limit($n);
    }

    public function offset(int $n): self
    {
        $this->offset = $n;
        return $this;
    }

    public function skip(int $n): self
    {
        return $this->offset($n);
    }

    public function withTrashed(): self
    {
        $this->trashed = 'with';
        return $this;
    }

    public function onlyTrashed(): self
    {
        $this->trashed = 'only';
        return $this;
    }

    /** @return array{0: string, 1: list<mixed>} */
    private function compileWhere(): array
    {
        $wheres = $this->wheres;
        $m = $this->model;
        if ($m::usesSoftDeletes()) {
            if ($this->trashed === 'without') {
                $wheres[] = 'deleted_at IS NULL';
            } elseif ($this->trashed === 'only') {
                $wheres[] = 'deleted_at IS NOT NULL';
            }
        }
        return [$wheres ? ' WHERE ' . implode(' AND ', $wheres) : '', $this->bindings];
    }

    /** @return array{0: string, 1: list<mixed>} */
    public function toSql(string $columns = '*'): array
    {
        $m = $this->model;
        [$where, $bindings] = $this->compileWhere();
        $sql = "SELECT $columns FROM " . $m::table() . $where;
        if ($this->orders) {
            $sql .= ' ORDER BY ' . implode(', ', $this->orders);
        }
        if ($this->limit !== null) {
            $sql .= ' LIMIT ' . $this->limit;
        }
        if ($this->offset !== null) {
            $sql .= ($this->limit === null ? ' LIMIT -1' : '') . ' OFFSET ' . $this->offset;
        }
        return [$sql, $bindings];
    }

    /** @return list<Model> */
    public function get(): array
    {
        [$sql, $bindings] = $this->toSql();
        $m = $this->model;
        return array_map(static function (array $row) use ($m): Model {
            $model = new $m();
            $model->setRawAttributes($row, true);
            $model->exists = true;
            return $model;
        }, DB::select($sql, $bindings));
    }

    public function first(): ?Model
    {
        $clone = clone $this;
        return $clone->limit(1)->get()[0] ?? null;
    }

    public function firstOrFail(): Model
    {
        return $this->first() ?? throw new \App\Exceptions\ModelNotFoundException($this->model . ' not found');
    }

    public function count(): int
    {
        $clone = clone $this;
        $clone->orders = [];
        $clone->limit = $clone->offset = null;
        [$sql, $bindings] = $clone->toSql('count(*)');
        return (int) DB::scalar($sql, $bindings);
    }

    public function exists(): bool
    {
        return $this->count() > 0;
    }

    /** @return list<mixed> */
    public function pluck(string $column): array
    {
        [$sql, $bindings] = $this->toSql($column);
        return array_column(DB::select($sql, $bindings), $column);
    }

    public function paginate(int $perPage = 15, ?int $page = null): Paginator
    {
        $page ??= max(1, (int) (app()->request()?->query('page', 1) ?? 1));
        $total = $this->count();
        $clone = clone $this;
        $items = $clone->limit($perPage)->offset(($page - 1) * $perPage)->get();
        return new Paginator($items, $total, $perPage, $page, app()->request()?->path() ?? '/');
    }

    /** @param array<string, mixed> $values */
    public function update(array $values): int
    {
        $m = $this->model;
        [$where, $bindings] = $this->compileWhere();
        $sets = implode(', ', array_map(static fn ($c) => "$c = ?", array_keys($values)));
        return DB::affecting('UPDATE ' . $m::table() . " SET $sets" . $where, [...array_values($values), ...$bindings]);
    }

    public function delete(): int
    {
        $m = $this->model;
        if ($m::usesSoftDeletes()) {
            return $this->update(['deleted_at' => now()]);
        }
        return $this->forceDelete();
    }

    public function forceDelete(): int
    {
        $m = $this->model;
        [$where, $bindings] = $this->compileWhere();
        return DB::affecting('DELETE FROM ' . $m::table() . $where, $bindings);
    }
}
