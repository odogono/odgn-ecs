import { describe, expect, it } from 'bun:test';

import { toCamelCase, toSnakeCase } from '../case';

describe('case conversion', () => {
  describe('toSnakeCase', () => {
    it.each([
      ['helloWorld', 'hello_world'],
      ['myVariableName', 'my_variable_name']
    ])(
      'should convert camelCase to snake_case: %s -> %s',
      (input, expected) => {
        expect(toSnakeCase(input)).toBe(expected);
      }
    );

    it.each([
      ['HelloWorld', 'hello_world'],
      ['MyVariableName', 'my_variable_name']
    ])(
      'should convert PascalCase to snake_case: %s -> %s',
      (input, expected) => {
        expect(toSnakeCase(input)).toBe(expected);
      }
    );

    it.each([
      ['hello-world', 'hello_world'],
      ['my-variable-name', 'my_variable_name']
    ])(
      'should convert kebab-case to snake_case: %s -> %s',
      (input, expected) => {
        expect(toSnakeCase(input)).toBe(expected);
      }
    );

    it.each([
      ['hello world', 'hello_world'],
      ['my variable name', 'my_variable_name']
    ])(
      'should convert space separated words to snake_case: %s -> %s',
      (input, expected) => {
        expect(toSnakeCase(input)).toBe(expected);
      }
    );

    it.each([
      ['hello', 'hello'],
      ['world', 'world']
    ])('should handle single word: %s -> %s', (input, expected) => {
      expect(toSnakeCase(input)).toBe(expected);
    });

    it('should handle empty string', () => {
      expect(toSnakeCase('')).toBeUndefined();
    });

    it.each([
      ['user123Name', 'user_123_name'],
      ['apiV2Endpoint', 'api_endpoint']
    ])('should handle strings with numbers: %s -> %s', (input, expected) => {
      expect(toSnakeCase(input)).toBe(expected);
    });

    it.each([
      ['hello123', 'hello_123'],
      ['123Hello', '123_hello']
    ])('should handle strings with numbers: %s -> %s', (input, expected) => {
      expect(toSnakeCase(input)).toBe(expected);
    });
  });
  describe('toCamelCase', () => {
    it.each([
      ['HelloWorld', 'helloWorld'],
      ['MyVariableName', 'myVariableName']
    ])(
      'should convert PascalCase to camelCase: %s -> %s',
      (input, expected) => {
        expect(toCamelCase(input)).toBe(expected);
      }
    );

    it.each([
      ['hello-world', 'helloWorld'],
      ['my-variable-name', 'myVariableName']
    ])(
      'should convert kebab-case to camelCase: %s -> %s',
      (input, expected) => {
        expect(toCamelCase(input)).toBe(expected);
      }
    );

    it.each([
      ['hello_world', 'helloWorld'],
      ['my_variable_name', 'myVariableName']
    ])(
      'should convert snake_case to camelCase: %s -> %s',
      (input, expected) => {
        expect(toCamelCase(input)).toBe(expected);
      }
    );

    it.each([
      ['hello world', 'helloWorld'],
      ['my variable name', 'myVariableName']
    ])(
      'should convert space separated words to camelCase: %s -> %s',
      (input, expected) => {
        expect(toCamelCase(input)).toBe(expected);
      }
    );

    it.each([
      [['hello-world', '-'], 'hello-World'],
      [['my_variable_name', '_'], 'my_Variable_Name']
    ])(
      'should handle custom join character: %s -> %s',
      ([input, joinChar], expected) => {
        expect(toCamelCase(input!, joinChar)).toBe(expected);
      }
    );

    it.each([
      ['hello', 'hello'],
      ['world', 'world']
    ])('should handle single word: %s -> %s', (input, expected) => {
      expect(toCamelCase(input)).toBe(expected);
    });

    it('should handle empty string', () => {
      expect(toCamelCase('')).toBe('');
    });

    it.each([
      ['user123Name', 'userName'],
      ['api-v2-endpoint', 'apiVEndpoint']
    ])('should handle strings with numbers: %s -> %s', (input, expected) => {
      expect(toCamelCase(input)).toBe(expected);
    });

    it.each([
      ['helloWorld', 'helloWorld'],
      ['myVariableName', 'myVariableName']
    ])(
      'should handle already camelCase strings: %s -> %s',
      (input, expected) => {
        expect(toCamelCase(input)).toBe(expected);
      }
    );

    it.each([
      ['hello123', 'hello_123'],
      ['123Hello', '123_hello']
    ])('should handle strings with numbers: %s -> %s', (input, expected) => {
      expect(toCamelCase(input)).toBe(expected);
    });
  });
});
