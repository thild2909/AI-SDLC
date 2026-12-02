# fx-laravel-blog

Benchmark fixture: a small blog shaped like a Laravel app, written in plain PHP 8.3 with **no composer and no
framework** (needs only `php` with pdo_sqlite and mbstring).

    php artisan migrate:fresh --seed   # database/database.sqlite (override with env DB_DATABASE)
    php artisan test                   # tests/run.php — every tests/Feature/*Test.php (fresh in-memory SQLite per test)
    php artisan test path/to/FooTest.php --filter=name
    php artisan migrate | migrate:rollback --step=N | migrate:reset | migrate:status | db:seed
    php artisan build                  # php -l every PHP file + CSS/JS brace check (no npm in this project)
    php artisan serve                  # http://127.0.0.1:8000

Layout (Laravel names, tiny implementations):

- `app/Models` (Post, Comment, User) on `app/Database/Model.php` — an Eloquent-like active record with a query
  builder (`where`, `orderBy`, `paginate`, ...), model events (`static::creating(...)` in `booted()`) and the
  `App\Database\SoftDeletes` trait.
- `app/Http/Controllers`, `app/Http/Kernel.php` (global + route middleware), `app/Policies` (resolved by
  `App\Support\Gate` / `$this->authorize()`), `app/Events` (`App\Support\Event`, with `Event::fake()`).
- `routes/web.php` (+ `routes/feed.php`) on `app/Routing/Router.php`.
- `database/migrations/*.php` return `new class extends Migration { up(); down(); }` and run SQL via
  `App\Database\DB::statement()`; `database/seeders/DatabaseSeeder.php`.
- `resources/views/**/*.blade.php` are plain PHP templates: print data ONLY with `<?= e($value) ?>`; a view
  extends a layout with `<?php $__extends = 'layouts.app'; ?>`; `<?= component('name', [...]) ?>` renders
  `resources/views/components/name.blade.php`. `resources/css/app.css` and `resources/js/app.js` are served as-is.
- `tests/Feature/*Test.php` extend `Tests\TestCase` (`get`, `post`, `put`, `delete`, `actingAs`, `assertSee`, ...).
