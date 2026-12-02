<?php

namespace App\Validation;

/** Rules: required, nullable, string, integer, email, min:N, max:N (string length / integer value), in:a,b */
final class Validator
{
    /** @param array<string, mixed> $data @param array<string, string|list<string>> $rules */
    private function __construct(private readonly array $data, private readonly array $rules)
    {
    }

    public static function make(array $data, array $rules): self
    {
        return new self($data, $rules);
    }

    /** @return array<string, mixed> validated data @throws ValidationException */
    public function validate(): array
    {
        $errors = [];
        $valid = [];
        foreach ($this->rules as $field => $rules) {
            $rules = is_array($rules) ? $rules : explode('|', $rules);
            $value = $this->data[$field] ?? null;
            if (is_string($value)) {
                $value = trim($value);
            }
            $present = $value !== null && $value !== '';
            if (!$present) {
                if (in_array('required', $rules, true)) {
                    $errors[$field][] = "The $field field is required.";
                } elseif (array_key_exists($field, $this->data)) {
                    $valid[$field] = null;
                }
                continue;
            }
            foreach ($rules as $rule) {
                [$name, $param] = array_pad(explode(':', $rule, 2), 2, null);
                $message = match ($name) {
                    'required', 'nullable' => null,
                    'string' => is_string($value) ? null : "The $field field must be a string.",
                    'integer' => filter_var($value, FILTER_VALIDATE_INT) !== false ? null : "The $field field must be an integer.",
                    'email' => filter_var($value, FILTER_VALIDATE_EMAIL) !== false ? null : "The $field field must be a valid email address.",
                    'max' => self::size($value) <= (int) $param ? null : "The $field field must not be greater than $param.",
                    'min' => self::size($value) >= (int) $param ? null : "The $field field must be at least $param.",
                    'in' => in_array((string) $value, explode(',', (string) $param), true) ? null : "The selected $field is invalid.",
                    default => throw new \InvalidArgumentException("Unknown validation rule [$name]"),
                };
                if ($message !== null) {
                    $errors[$field][] = $message;
                }
            }
            $valid[$field] = $value;
        }
        if ($errors) {
            throw new ValidationException($errors);
        }
        return $valid;
    }

    private static function size(mixed $value): int
    {
        return is_int($value) ? $value : mb_strlen((string) $value);
    }
}
