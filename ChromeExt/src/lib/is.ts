export class is {

    private static readonly typeString: string = typeof ''
    private static readonly typeBoolean: string = typeof true
    private static readonly typeNumber: string = typeof 1
    private static readonly typeObject: string = typeof {}
    private static readonly typeFunction: string = typeof (() => {})

    static nil(val: unknown): val is null|undefined
    {
        return val === undefined || val === null
    }

    static string(val: unknown): val is string
    {
        return typeof val === is.typeString
    }

    static nonEmptyString(val: unknown): val is string
    {
        return is.string(val) && val.length !== 0
    }

    static boolean(val: unknown): val is boolean
    {
        return typeof val === is.typeBoolean
    }

    static number(val: unknown): val is number
    {
        return typeof val === is.typeNumber
    }

    static float(val: unknown): val is number
    {
        return is.number(val) && !isNaN(val)
    }

    static floatInRange(val: unknown, min: number, max: number): val is number
    {
        return is.float(val) && min <= val && val <= max
    }

    static int(val: unknown): val is number
    {
        return is.float(val) && Math.floor(val) === val
    }

    static intInRange(val: unknown, min: number, max: number): val is number
    {
        return is.int(val) && min <= val && val <= max
    }

    static Date(val: unknown): val is Date
    {
        // instanceof doesn't work when date traversed a script context boundary and dates can be invalid:
        // https://stackoverflow.com/a/44198641/4017937
        return !is.nil(val) && Object.prototype.toString.call(val) === "[object Date]" && !isNaN((<Date> val).getTime());
    }

    static object(val: unknown): val is {[p: string|symbol]: unknown}
    {
        return !is.nil(val) && typeof val === is.typeObject
    }

    public static nonEmptyObject(val: unknown): val is { [p: string|symbol]: unknown } {
        return !is.nil(val) && typeof val === is.typeObject && Object.keys(val).length !== 0;
    }

    public static mapObject<T>(val: unknown, elemChecker: (elem: unknown) => elem is T): val is {[p: string]: T} {
        return is.object(val) && !is.array(val) && !Object.values(val).some(v => !elemChecker(v));
    }
    public static stringMapObject(val: unknown): val is {[p: string]: string} {
        return is.mapObject(val, is.string);
    }

    /**
     * Structural equality for JSON-like data (primitives, arrays, plain objects). Key order doesn't matter.
     */
    public static deepEqual(a: unknown, b: unknown): boolean {
        if (Object.is(a, b)) {
            return true;
        }
        if (is.array(a) || is.array(b)) {
            if (!is.array(a) || !is.array(b) || a.length !== b.length) {
                return false;
            }
            return a.every((elem, index) => is.deepEqual(elem, b[index]));
        }
        if (!is.object(a) || !is.object(b)) {
            return false;
        }
        const keysOfA = Object.keys(a);
        if (keysOfA.length !== Object.keys(b).length) {
            return false;
        }
        return keysOfA.every(key => Object.hasOwn(b, key) && is.deepEqual(a[key], b[key]));
    }

    static array(val: unknown): val is unknown[];
    static array<T>(val: unknown, elemGuard: (elem: unknown) => elem is T): val is T[];
    static array<T>(val: unknown, elemGuard?: (elem: unknown) => elem is T): val is T[] {
        return val instanceof Array && (is.nil(elemGuard) || !val.some(elem => !elemGuard(elem)));
    }

    static fun(val: unknown): val is Function
    {
        return typeof val === is.typeFunction
    }

    static iterator<T>(val: unknown): val is Iterator<T>
    {
        return is.object(val) && is.fun(val['next'])
    }

    static iterable<T>(val: unknown): val is Iterable<T>
    {
        return is.object(val) && is.fun(val[Symbol.iterator])
    }

}
