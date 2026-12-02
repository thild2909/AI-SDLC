<?php

namespace App\Database;

abstract class Seeder
{
    abstract public function run(): void;

    /** @param class-string<Seeder>|list<class-string<Seeder>> $seeders */
    public function call(string|array $seeders): void
    {
        foreach ((array) $seeders as $class) {
            (new $class())->run();
        }
    }
}
