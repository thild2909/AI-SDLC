<?php

namespace App\Database;

/** database/migrations/*.php each `return new class extends Migration { up(); down(); };` */
abstract class Migration
{
    abstract public function up(): void;

    abstract public function down(): void;
}
