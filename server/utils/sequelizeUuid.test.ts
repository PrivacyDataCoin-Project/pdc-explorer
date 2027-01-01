import assert from "node:assert/strict";
import test from "node:test";
import { DataTypes, Sequelize, Transaction } from "sequelize";

test("Sequelize generates UUID defaults and transaction IDs", () => {
    const sequelize = new Sequelize("postgres://localhost/test", { logging: false });
    const model = sequelize.define("uuid_test", {
        v1: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV1 },
        v4: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4 },
    });
    const instance = model.build();
    assert.match(instance.get("v1") as string, /^[\da-f]{8}-[\da-f]{4}-1[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
    assert.match(instance.get("v4") as string, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
    const transaction = new Transaction(sequelize, {});
    assert.match(transaction.id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
});
