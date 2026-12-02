<?php

namespace App\Models;

use App\Database\Model;
use App\Support\Str;
use App\Validation\ValidationException;

/**
 * @property int $id
 * @property string $name
 * @property string $slug
 */
class Tag extends Model
{
    public const MAX_PER_POST = 5;

    protected static string $table = 'tags';

    /**
     * "Laravel, php, PHP" => ['laravel' => 'Laravel', 'php' => 'php'] (slug => name; duplicates by slug dropped).
     * @throws ValidationException (field "tags") for more than 5 tags or an over-long tag
     * @return array<string, string>
     */
    public static function parse(?string $input): array
    {
        $tags = [];
        foreach (explode(',', (string) $input) as $name) {
            $name = trim((string) preg_replace('/\s+/', ' ', $name));
            $slug = Str::slug($name);
            if ($slug === '') {
                continue;
            }
            if (mb_strlen($name) > 50) {
                throw ValidationException::withMessages(['tags' => 'Each tag may be at most 50 characters.']);
            }
            $tags[$slug] ??= $name;
        }
        if (count($tags) > self::MAX_PER_POST) {
            throw ValidationException::withMessages(['tags' => 'A post may have at most ' . self::MAX_PER_POST . ' tags.']);
        }
        return $tags;
    }

    public static function findOrCreate(string $slug, string $name): self
    {
        /** @var self|null $tag */
        $tag = static::query()->where('slug', $slug)->first();
        return $tag ?? static::create(['name' => $name, 'slug' => $slug]);
    }

    public function url(): string
    {
        return '/tags/' . rawurlencode($this->slug);
    }
}
