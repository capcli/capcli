export type PropValue = string | number | boolean | object | null | undefined;

export function ownPropValue(obj: object, key: string | symbol): PropValue {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

export function createWithDescriptors<T>(descriptors: PropertyDescriptorMap): T {
  const create: (proto: null, descriptors: PropertyDescriptorMap) => T = Object.create;
  return create(null, descriptors);
}

export function applyWithArg<R>(fn: (arg: never) => PropValue, arg: PropValue): R {
  const apply: (target: (arg: never) => PropValue, thisArg: undefined, args: readonly PropValue[]) => R = Reflect.apply;
  return apply(fn, undefined, [arg]);
}
