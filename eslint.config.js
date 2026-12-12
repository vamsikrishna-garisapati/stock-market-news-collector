import js from '@eslint/js';
import globals from 'globals';

export default [
    {
        ignores: ['storage/**', 'node_modules/**'],
    },
    js.configs.recommended,
    {
        files: ['src/**/*.js', 'scripts/**/*.js', 'tests/**/*.js'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'module',
            globals: {
                ...globals.node,
            },
        },
        rules: {
            eqeqeq: ['error', 'always'],
            'no-console': 'error',
            'no-implicit-coercion': 'error',
            'no-var': 'error',
            'prefer-const': 'error',
        },
    },
    {
        files: ['scripts/**/*.js'],
        rules: {
            'no-console': 'off',
        },
    },
];
